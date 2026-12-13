import { RedisClient, SQL } from "bun";
import { afterEach, expect, spyOn, test } from "bun:test";
import { handle } from "./server";

const saved = { DATABASE_URL: process.env.DATABASE_URL, VALKEY_URL: process.env.VALKEY_URL };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// 요청 하나를 처리하는 동안 콘솔로 나간 내용을 모은다. 비밀번호는 응답 본문뿐 아니라 로그로도 나가면 안 된다(README "로그에 시크릿을 쓰지 않는다").
async function handleWithLogs(path: string): Promise<{ status: number; body: string; logs: string[] }> {
  const logs: string[] = [];
  const spies = (["debug", "error", "info", "log", "warn"] as const).map((method) =>
    spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => Bun.inspect(a)).join(" "));
    }),
  );
  try {
    const res = await handle(new Request(`http://app${path}`));
    return { status: res.status, body: await res.text(), logs };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

// 실패 경로는 로그를 남긴다. 비어 있으면 가로채기가 빗나가 비밀번호 단언이 아무것도 보지 않은 것이다.
function expectNoLeak(r: { status: number; body: string; logs: string[] }) {
  expect(r.status).toBe(503);
  expect(r.body).not.toContain("pw-should-not-leak");
  expect(r.logs).not.toHaveLength(0);
  for (const line of r.logs) expect(line).not.toContain("pw-should-not-leak");
}

test("/healthz는 200 ok", async () => {
  const res = await handle(new Request("http://app/healthz"));
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("ok");
});

test("/는 200 hello from homelab-smoke", async () => {
  const res = await handle(new Request("http://app/"));
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("hello from homelab-smoke");
});

test("연결 env가 없으면 503", async () => {
  delete process.env.DATABASE_URL;
  delete process.env.VALKEY_URL;
  expect((await handle(new Request("http://app/healthz/db"))).status).toBe(503);
  expect((await handle(new Request("http://app/healthz/cache"))).status).toBe(503);
});

test("꼴이 틀린 연결 URL도 503이고 비밀번호를 내보내지 않는다", async () => {
  // 생성자가 던지는 경로를 지나게 하려는 입력이다. 생성자가 던지지 않게 되면 이 시험은 그 경로를 보지 못하므로 먼저 확인한다.
  const dbUrl = "postgres://u:pw-should-not-leak@:bad:port/db";
  const kvUrl = "redis://u:pw-should-not-leak@:bad:port";
  expect(() => new SQL(dbUrl)).toThrow();
  expect(() => new RedisClient(kvUrl)).toThrow();
  process.env.DATABASE_URL = dbUrl;
  process.env.VALKEY_URL = kvUrl;
  for (const path of ["/healthz/db", "/healthz/cache"]) expectNoLeak(await handleWithLogs(path));
});

// 닫힌 포트로 접속 실패를 만든다. 응답 본문과 로그에 연결 문자열의 비밀번호가 나오지 않아야 한다.
test("접속 실패는 503이고 비밀번호를 내보내지 않는다", async () => {
  process.env.DATABASE_URL = "postgresql://u:pw-should-not-leak@127.0.0.1:1/db?sslmode=disable";
  process.env.VALKEY_URL = "redis://default:pw-should-not-leak@127.0.0.1:1/0";
  for (const path of ["/healthz/db", "/healthz/cache"]) expectNoLeak(await handleWithLogs(path));
});
