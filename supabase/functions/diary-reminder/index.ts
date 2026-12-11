// 日記アプリの「日記を書きましょう」通知（毎晩21:30）
//
// - 定期実行（pg_cron、毎日 12:30 UTC = 21:30 JST）から呼ばれると、
//   今日（日本時間）の日記がまだ Notion になければ、登録済みの端末に Web Push を送る。
//   定期実行からの呼び出しは、ヘッダー x-cron-key が dy_config.cron_key と同じときだけ受け付ける。
// - アプリ（ログイン済み・ALLOWED_EMAIL のアカウントのみ）からは、
//   subscribe（通知先の登録）/ unsubscribe（解除）/ status（登録済みか）/ test（テスト通知）を受け付ける。
//
// 通知の鍵（VAPID）は運動ログと共通（wl_secrets の vapid_public / vapid_private）。
// どちらも quruquruyuki.github.io 上のアプリなので同じ鍵で送れる。
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import webpush from "npm:web-push@3.6.7";
import { createClient } from "npm:@supabase/supabase-js@2";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const admin = createClient(SB_URL, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });

// Secrets は名前のゆれ（大文字小文字・空白など）に強く読む（diary 関数と同じ）
const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string, ...aliases: string[]): string {
  const wanted = new Set([name, ...aliases].map(norm));
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (wanted.has(norm(k))) return v.trim().replace(/^["']|["']$/g, "").trim();
  }
  return "";
}
const NOTION_API_KEY = env("NOTION_API_KEY", "NOTION_KEY", "NOTION_TOKEN");
const NOTION_DATABASE_ID = env("NOTION_DATABASE_ID", "NOTION_DB_ID", "DATABASE_ID").replace(/-/g, "");
const ALLOWED_EMAIL = env("ALLOWED_EMAIL").toLowerCase();

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-cron-key",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });

let vapidReady = false;
async function setupVapid() {
  if (vapidReady) return;
  const { data, error } = await admin.from("wl_secrets").select("name,value").in("name", ["vapid_public", "vapid_private"]);
  if (error) throw error;
  const s = Object.fromEntries((data ?? []).map((r) => [r.name, r.value]));
  if (!s.vapid_public || !s.vapid_private) throw new Error("通知用の鍵（VAPID）が見つかりません");
  webpush.setVapidDetails("https://quruquruyuki.github.io/diary/", s.vapid_public, s.vapid_private);
  vapidReady = true;
}

async function cronKey(): Promise<string> {
  const { data } = await admin.from("dy_config").select("value").eq("key", "cron_key").maybeSingle();
  return data?.value ?? "";
}

// 日本時間の今日（YYYY-MM-DD）
const todayJst = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10);

// 今日の日記がもう Notion にあるか（調べられなければ「ない」とみなして通知する）
async function hasDiaryToday(): Promise<boolean> {
  if (!NOTION_API_KEY || !NOTION_DATABASE_ID) return false;
  try {
    const res = await fetch(`https://api.notion.com/v1/databases/${NOTION_DATABASE_ID}/query`, {
      method: "POST",
      headers: { "Authorization": `Bearer ${NOTION_API_KEY}`, "Content-Type": "application/json", "Notion-Version": "2022-06-28" },
      body: JSON.stringify({ filter: { property: "Date", date: { equals: todayJst() } }, page_size: 1 }),
    });
    if (!res.ok) { console.error("notion", res.status, await res.text()); return false; }
    const data = await res.json();
    return (data.results ?? []).length > 0;
  } catch (e) {
    console.error("notion", e);
    return false;
  }
}

type Sub = { endpoint: string; p256dh: string; auth: string };

async function send(subs: Sub[], payload: { title: string; body: string }) {
  await setupVapid();
  let sent = 0;
  for (const s of subs) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify({ ...payload, tag: "diary-reminder" }),
        { TTL: 3 * 3600, urgency: "normal" },
      );
      sent++;
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      // 端末側で通知が無効になった・アプリが消された → 登録を消す
      if (code === 404 || code === 410) await admin.from("dy_push_subs").delete().eq("endpoint", s.endpoint);
      else console.error("push failed", code, String(e));
    }
  }
  return sent;
}

async function allSubs(): Promise<Sub[]> {
  const { data, error } = await admin.from("dy_push_subs").select("endpoint,p256dh,auth");
  if (error) throw error;
  return data ?? [];
}

// 通知の文言（15種類）。日付ごとに順番に回すので、15日間は同じ文言が出ない
const REMINDERS = [
  "今日はどんな一日でしたか？",
  "寝る前に、今日のことを少しだけ残しておきましょう",
  "一行だけでもOK。今日の出来事を書いておきましょう",
  "1か月前・1年前の自分からの問いが待っています",
  "今日いちばん笑ったのは、どんな瞬間でしたか？",
  "1年後の自分が、今日の日記を読むのを楽しみにしています",
  "今日のモヤモヤ、書くと少し軽くなるかもしれません",
  "今日の「よかったこと」をひとつ教えてください",
  "何もない日こそ、書いておくと後で宝物になります",
  "今日がんばった自分に、一言かけてあげましょう",
  "今日、ふと思いついたことはありましたか？",
  "3分だけ、今日の自分と向き合ってみませんか",
  "今日の出来事、忘れないうちにメモしておきましょう",
  "子どもたちとの今日のひとコマ、残しておきませんか？",
  "明日の自分へ。今日のことを書いて渡しておきましょう",
];
// 日本時間の日付から、その日の文言を選ぶ
function todaysMessage() {
  const day = Math.floor((Date.now() + 9 * 3600_000) / 86400_000);
  return REMINDERS[day % REMINDERS.length];
}

async function requireUser(req: Request) {
  const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await admin.auth.getUser(token);
  if (error || !data?.user) return null;
  if (!ALLOWED_EMAIL || (data.user.email ?? "").toLowerCase() !== ALLOWED_EMAIL) return null;
  return data.user;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    const body = await req.json().catch(() => ({}));

    // ── 定期実行（毎晩21:30）──
    const key = req.headers.get("x-cron-key");
    if (key) {
      if (key !== (await cronKey())) return json({ error: "forbidden" }, 403);
      if (!body.force && (await hasDiaryToday())) return json({ ok: true, skipped: "already written" });
      const msg = todaysMessage();
      const sent = await send(await allSubs(), { title: "📓 日記を書きましょう", body: msg });
      return json({ ok: true, sent });
    }

    // ── アプリから ──
    const user = await requireUser(req);
    if (!user) return json({ error: "ログインしてください" }, 401);

    switch (body.action) {
      case "subscribe": {
        const s = body.sub;
        if (!s?.endpoint || !s?.keys?.p256dh || !s?.keys?.auth) return json({ error: "通知先の情報が足りません" }, 400);
        const { error } = await admin.from("dy_push_subs").upsert({
          endpoint: s.endpoint, user_id: user.id, p256dh: s.keys.p256dh, auth: s.keys.auth,
        });
        if (error) throw error;
        return json({ ok: true });
      }
      case "unsubscribe": {
        if (body.endpoint) await admin.from("dy_push_subs").delete().eq("endpoint", body.endpoint);
        return json({ ok: true });
      }
      case "status": {
        const { data } = await admin.from("dy_push_subs").select("endpoint").eq("endpoint", String(body.endpoint ?? "")).maybeSingle();
        return json({ subscribed: !!data });
      }
      case "test": {
        const { data } = await admin.from("dy_push_subs").select("endpoint,p256dh,auth").eq("user_id", user.id);
        const sent = await send(data ?? [], { title: "📓 日記を書きましょう", body: "テスト通知です。毎晩21:30にこう届きます" });
        return json({ ok: true, sent });
      }
      default:
        return json({ error: "unknown action" }, 400);
    }
  } catch (e) {
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, 500);
  }
});
