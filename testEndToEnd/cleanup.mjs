import { readFileSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const text = readFileSync(resolve(__dirname, ".env"), "utf8");
const lines = text.trim().split("\n");
const user = lines[0].split("=", 2)[1].replace(/['"]/g, "").trim();
const pass = lines[1].split("=", 2)[1].replace(/['"]/g, "").trim();

let cookieJar = {};
let token = "";

function xdev() {
  const h = "0123456789abcdef";
  let id = "66";
  for (let i = 0; i < 22; i++) id += h[Math.floor(Math.random() * 16)];
  return JSON.stringify({ platform: "web", os: "Windows 10", device: "Firefox 117.0", name: "", version: 6070, id, channel: "website", campaign: "", websocket: "" });
}

async function api(method, url, body) {
  const headers = { "Content-Type": "application/json", "x-device": xdev(), "X-Requested-With": "XMLHttpRequest" };
  if (token) headers["t"] = token;
  const c = Object.entries(cookieJar).map(([k, v]) => k + "=" + v).join("; ");
  if (c) headers["Cookie"] = c;
  const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const sc = res.headers.get("set-cookie");
  if (sc) sc.split(",").forEach((e) => { const p = e.split(";")[0].trim(); const eq = p.indexOf("="); if (eq > 0) cookieJar[p.substring(0, eq)] = p.substring(eq + 1); });
  const text = await res.text();
  try { return { status: res.status, data: JSON.parse(text), ok: res.ok }; } catch { return { status: res.status, data: text, ok: false }; }
}

async function main() {
  const r = await api("POST", "https://ticktick.com/api/v2/user/signon?wc=true&remember=true", { username: user, password: pass });
  if (!r.ok) { console.log("Login failed:", r.data); return; }
  token = r.data.token;
  console.log("Login OK");

  // GET /batch/check/0 to find all tasks
  const t = await api("GET", "https://api.ticktick.com/api/v2/batch/check/0");
  if (t.ok && t.data && t.data.syncTaskBean && Array.isArray(t.data.syncTaskBean.update)) {
    const tasks = t.data.syncTaskBean.update;
    const testTasks = tasks.filter((t) => t.title && t.title.startsWith("E2E-"));
    console.log("Found " + testTasks.length + " E2E test tasks out of " + tasks.length + " total");
    for (const tt of testTasks) {
      console.log("  Deleting: " + tt.id + " " + tt.title);
      const modTime = new Date().toISOString().replace("Z", "+0000");
      const del = await api("POST", "https://api.ticktick.com/api/v2/batch/task", { add: [], update: [{ id: tt.id, projectId: tt.projectId || "inbox122979062", modifiedTime: modTime, deleted: 1, status: -1 }], delete: [] });
      console.log("  Result: " + del.status + " " + JSON.stringify(del.data).substring(0, 100));
    }
  } else {
    console.log("No tasks found or unexpected response format", JSON.stringify(t.data).substring(0, 200));
  }
  console.log("Cleanup done");
}

main().catch((e) => console.error(e));
