// 정기 점검(.github/workflows/uptime.yml)이 부르는 스크립트. 의존성 없이 Node 22의 fetch만 씁니다.
// 복구 우선순위 순서로 확인합니다: 조회 화면 → API·DB → 검색. (AI는 꺼져 있어도 다른 기능이 돌아가야 해서 보지 않습니다)
// 결과는 uptime-result.md에 표로 남기고, 하나라도 실패하면 종료 코드 1.
// 로컬에서: API_URL=http://localhost:3200 WEB_URL=http://localhost:3201 node scripts/uptime-check.mjs
import { writeFileSync } from "node:fs";

const API = (process.env.API_URL ?? "").replace(/\/$/, "");
const WEB = (process.env.WEB_URL ?? "").replace(/\/$/, "");
const RUNBOOK = process.env.RUNBOOK_URL; // 워크플로가 넣어 줌. 실패한 항목마다 복구 안내의 해당 칸으로 바로 가는 링크를 붙입니다.
// Render 무료 서버는 잠들어 있으면 깨어나는 데 1분 가까이 걸려서 넉넉히 기다리고 한 번 더 시도합니다.
const TIMEOUT = 90_000;
const RETRIES = 2;

async function get(url) {
  let last;
  for (let i = 0; i < RETRIES; i++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });
      const text = await res.text();
      // Render 앞단(Cloudflare)이 봇 확인 화면을 내면 우리 서버까지 오지도 않은 것이라 따로 알립니다.
      if (text.includes("<title>Just a moment...</title>")) throw new Error(`Cloudflare 보안 확인 화면 (HTTP ${res.status}): 서버가 아니라 Render 앞단에서 막힘`);
      return { status: res.status, text };
    } catch (e) {
      last = e;
      if (String(e?.message).startsWith("Cloudflare")) break; // 다시 시도해도 같아서 바로 끝냅니다
    }
  }
  throw last;
}

const checks = [
  {
    name: "조회 화면 (메인)",
    runbook: "조회-화면이-안-뜰-때",
    run: async () => {
      const { status } = await get(`${WEB}/`);
      if (status !== 200) throw new Error(`HTTP ${status}`);
    },
  },
  {
    name: "API · DB (/health)",
    runbook: "api나-db가-응답하지-않을-때",
    run: async () => {
      const { status, text } = await get(`${API}/health`);
      if (status !== 200 || !text.includes('"ok":true')) throw new Error(`HTTP ${status} ${text.slice(0, 80)}`);
    },
  },
  {
    name: "차종 검색 (현대 투싼)",
    runbook: "검색-결과가-나오지-않을-때",
    run: async () => {
      const { status, text } = await get(`${API}/cars/search?q=${encodeURIComponent("현대 투싼")}`);
      if (status !== 200) throw new Error(`HTTP ${status}`);
      const rows = JSON.parse(text);
      if (!Array.isArray(rows) || !rows.some((r) => r.name === "투싼")) throw new Error(`투싼이 결과에 없음 (${Array.isArray(rows) ? rows.length : "?"}건)`);
    },
  },
];

const lines = ["| 확인 | 결과 | 복구 안내 |", "|---|---|---|"];
let failed = 0;
for (const c of checks) {
  const started = Date.now();
  try {
    await c.run();
    lines.push(`| ${c.name} | 통과 (${Date.now() - started}ms) | |`);
  } catch (e) {
    failed++;
    const anchor = String(e?.message).startsWith("Cloudflare") ? "cloudflare-보안-확인-화면이-뜰-때" : c.runbook;
    const guide = RUNBOOK ? `[보기](${RUNBOOK}#${encodeURIComponent(anchor)})` : `docs/runbook.md#${anchor}`;
    lines.push(`| ${c.name} | **실패**: ${String(e?.message ?? e).replace(/\|/g, "/").replace(/\s+/g, " ")} | ${guide} |`);
  }
}
const md = lines.join("\n");
writeFileSync("uptime-result.md", md + "\n");
console.log(md);
process.exit(failed ? 1 : 0);
