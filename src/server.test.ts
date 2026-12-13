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

// 요청 하나를 처리하는 동안 콘솔과 process.stdout·stderr 로 나간 내용을 모은다. 비밀번호는 응답 본문뿐 아니라 로그로도 나가면 안 된다(README "로그에 시크릿을 쓰지 않는다").
// console.* 가 process.stdout·stderr.write 를 거친다고 기대지 않고 둘을 따로 가로챈다. 끝나면 원래 함수로 되돌린다.
async function captureOutput<T>(run: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
  const logs: string[] = [];
  const decoder = new TextDecoder();
  const consoleSpies = (["debug", "error", "info", "log", "warn"] as const).map((method) =>
    spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((a) => Bun.inspect(a)).join(" "));
    }),
  );
  const streamSpies = [process.stdout, process.stderr].map((stream) =>
    spyOn(stream, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      logs.push(typeof chunk === "string" ? chunk : decoder.decode(chunk));
      // write(chunk, cb)·write(chunk, encoding, cb) 꼴의 완료 콜백을 기다리는 코드가 멈추지 않게 부른다.
      const done = rest.find((a) => typeof a === "function") as (() => void) | undefined;
      if (done) queueMicrotask(done);
      return true;
    }) as typeof stream.write),
  );
  try {
    return { result: await run(), logs };
  } finally {
    for (const spy of [...consoleSpies, ...streamSpies]) spy.mockRestore();
  }
}

async function handleWithLogs(path: string): Promise<{ status: number; body: string; logs: string[] }> {
  const { result, logs } = await captureOutput(async () => {
    const res = await handle(new Request(`http://app${path}`));
    return { status: res.status, body: await res.text() };
  });
  return { ...result, logs };
}

// 로그를 하나도 남기지 않는 실패 경로도 계약을 지킨다. 수집기가 빗나가지 않는지는 아래 대조 시험이 본다.
function expectNoLeak(r: { status: number; body: string; logs: string[] }) {
  expect(r.status).toBe(503);
  expect(r.body).not.toContain("pw-should-not-leak");
  for (const line of r.logs) expect(line).not.toContain("pw-should-not-leak");
}

// 수집기 대조: 통로마다 알려진 표지를 써서 모두 잡히는지, 끝난 뒤 원래 함수로 돌아오는지 본다.
// 이 시험이 실패하면 아래 비밀번호 시험의 로그 단언은 아무것도 보지 않은 것이다.
test("수집기는 콘솔과 표준 출력·오류 쓰기를 모두 잡고 끝나면 되돌린다", async () => {
  const writers = () => [console.debug, console.error, console.info, console.log, console.warn, process.stdout.write, process.stderr.write];
  const before = writers();
  const { logs } = await captureOutput(async () => {
    console.debug("marker-debug");
    console.error("marker-error");
    console.info("marker-info");
    console.log("marker-log");
    console.warn("marker-warn");
    process.stdout.write("marker-stdout\n");
    process.stderr.write(new TextEncoder().encode("marker-stderr-bytes"));
    await new Promise<void>((resolve) => process.stderr.write("marker-stderr-cb", () => resolve()));
  });
  const all = logs.join("\n");
  for (const marker of ["debug", "error", "info", "log", "warn", "stdout", "stderr-bytes", "stderr-cb"]) {
    expect(all).toContain(`marker-${marker}`);
  }
  writers().forEach((fn, i) => expect(fn).toBe(before[i]));
});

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
