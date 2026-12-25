// 定时自动复盘测试：review-state.schedule 字段、钩子提醒停用、set/clear、runReview 保留、
// setReviewSchedule / systemd 单元生成（纯函数 + 注入 systemdDir/run），以及 dist CLI 的 review/schedule 命令。
import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  clearReviewSchedule,
  defaultReviewState,
  dueReminder,
  localDate,
  normalizeReviewState,
  readReviewStateFile,
  reviewStatePath,
  setReviewSchedule,
  writeReviewState,
} from "../core/review.ts"
import { createMemory } from "../core/api.ts"
import {
  REVIEW_SERVICE_NAME,
  REVIEW_TIMER_NAME,
  buildReviewSystemdUnits,
  installReviewSchedule,
  removeReviewSchedule,
} from "../cli.ts"
import { makeTempDir } from "./helpers.ts"

const DIST_CLI = fileURLToPath(new URL("../../dist/cli.js", import.meta.url))
const HAS_DIST = existsSync(DIST_CLI)

// ------------------------------------------------------------------ review-state.schedule

test("normalizeReviewState: schedule 合法保留 / 非法丢弃 / every 回退 interval", () => {
  const today = "2026-12-25"
  const base = defaultReviewState(today)
  const ok = normalizeReviewState({ ...base, schedule: { enabled: true, time: " 03:00 ", every_days: 3 } }, today)
  assert.deepEqual(ok?.schedule, { enabled: true, time: "03:00", every_days: 3 })

  const badTime = normalizeReviewState({ ...base, schedule: { enabled: true, time: "25:00", every_days: 3 } }, today)
  assert.equal(badTime?.schedule, undefined)

  const disabled = normalizeReviewState({ ...base, schedule: { enabled: false, time: "03:00" } }, today)
  assert.equal(disabled?.schedule, undefined)

  const badEvery = normalizeReviewState({ ...base, schedule: { enabled: true, time: "03:00", every_days: 0 } }, today)
  assert.deepEqual(badEvery?.schedule, { enabled: true, time: "03:00", every_days: base.interval_days })
})

test("dueReminder: 开启 schedule 后即使到期也不提醒；没有 schedule 时照旧提醒", () => {
  const today = "2026-12-25"
  const state = { ...defaultReviewState("2026-12-18"), next_due: "2026-12-20" }
  assert.ok(dueReminder(state, today), "没有 schedule 时到期应提醒")
  const scheduled = { ...state, schedule: { enabled: true, time: "03:00", every_days: 7 } }
  assert.equal(dueReminder(scheduled, today), null, "开了定时任务后钩子不再提醒")
})

test("提醒文案：提示可手动改周期（interval_days）+ 可用 schedule 定时自动（开启后钩子停用）", () => {
  const due = dueReminder(defaultReviewState("2026-12-21"), "2026-12-28")
  assert.ok(due)
  assert.ok(due.message.includes("周期 7 天"))
  assert.ok(due.message.includes("interval_days"))
  assert.ok(due.message.includes("next_due"))
  assert.ok(due.message.includes("node dist/cli.js schedule"))
  assert.ok(due.message.includes("停用"))
})

test("setReviewSchedule / clearReviewSchedule: 写 schedule + interval_days + 重算 next_due；clear 移除", async () => {
  const { dir, cleanup } = await makeTempDir("gm-sched-")
  try {
    const globalRoot = join(dir, "global")
    const path = reviewStatePath(globalRoot)
    await writeReviewState(
      globalRoot,
      {
        interval_days: 7,
        last_run: "2026-12-21",
        next_due: "2026-12-28",
        last_reminded_date: null,
        promoted_signatures: [],
      },
      path,
    )
    const now = new Date(2026, 11, 25, 12, 0, 0)

    // every=1 → last_run+1 已过 → next_due 落到今天
    const s = await setReviewSchedule(globalRoot, { time: "03:00", everyDays: 1 }, now)
    assert.deepEqual(s.schedule, { enabled: true, time: "03:00", every_days: 1 })
    assert.equal(s.interval_days, 1)
    assert.equal(s.next_due, "2026-12-25")

    // every=7 → last_run+7 = 12-28
    const s2 = await setReviewSchedule(globalRoot, { time: "04:30", everyDays: 7 }, now)
    assert.deepEqual(s2.schedule, { enabled: true, time: "04:30", every_days: 7 })
    assert.equal(s2.next_due, "2026-12-28")

    const read = await readReviewStateFile(path, "2026-12-25")
    assert.deepEqual(read?.schedule, { enabled: true, time: "04:30", every_days: 7 })

    await assert.rejects(() => setReviewSchedule(globalRoot, { time: "3:00", everyDays: 7 }, now), /HH:MM/)
    await assert.rejects(() => setReviewSchedule(globalRoot, { time: "03:00", everyDays: 0 }, now), /1–365|1 and 365|between 1/)

    const cleared = await clearReviewSchedule(globalRoot, now)
    assert.equal(cleared.schedule, undefined)
    const read2 = await readReviewStateFile(path, "2026-12-25")
    assert.equal(read2?.schedule, undefined)
  } finally {
    await cleanup()
  }
})

test("memory_review 写回 review-state 时保留 schedule 字段", async () => {
  const { dir, cleanup } = await makeTempDir("gm-sched-review-")
  try {
    const globalRoot = join(dir, "global")
    const projectRoot = join(dir, "project")
    const memory = createMemory({ globalRoot, projectRoot, currentProject: "demo" })
    await memory.save({ scope: "global", title: "demo entry", content: "demo content" })

    await writeReviewState(globalRoot, {
      interval_days: 7,
      last_run: "2026-12-21",
      next_due: "2026-12-20",
      last_reminded_date: null,
      promoted_signatures: [],
    })
    await setReviewSchedule(globalRoot, { time: "03:00", everyDays: 7 }, new Date(2026, 11, 25))

    const out = await memory.review({})
    assert.match(out, /下次到期/)
    const today = localDate(new Date())
    const state = await readReviewStateFile(reviewStatePath(globalRoot), today)
    assert.deepEqual(state?.schedule, { enabled: true, time: "03:00", every_days: 7 })
    assert.equal(state?.last_run, today)
  } finally {
    await cleanup()
  }
})

// ------------------------------------------------------------------ systemd 单元 / 安装

test("buildReviewSystemdUnits: OnCalendar / Persistent / ExecStart --if-due / 带空格路径加引号", () => {
  const units = buildReviewSystemdUnits({
    nodePath: "/usr/local/bin/node",
    cliPath: "/repo/dist/cli.js",
    globalRoot: "/root/.config/opencode/memory",
    time: "03:00",
  })
  assert.ok(units.timer.includes("OnCalendar=*-*-* 03:00:00"))
  assert.ok(units.timer.includes("Persistent=true"))
  assert.ok(units.timer.includes(`Unit=${REVIEW_SERVICE_NAME}`))
  assert.ok(units.service.includes("Type=oneshot"))
  assert.ok(
    units.service.includes(
      '"/usr/local/bin/node" "/repo/dist/cli.js" review --global "/root/.config/opencode/memory" --if-due',
    ),
  )
  const spaced = buildReviewSystemdUnits({
    nodePath: "/usr/bin/node",
    cliPath: "/a b/cli.js",
    globalRoot: "/x y/memory",
    time: "23:59",
  })
  assert.ok(spaced.service.includes('"/a b/cli.js"'))
  assert.ok(spaced.service.includes('"/x y/memory"'))
  assert.ok(spaced.timer.includes("OnCalendar=*-*-* 23:59:00"))
})

test("installReviewSchedule / removeReviewSchedule（注入 systemdDir 与 run，不碰真实 systemd）", async () => {
  const { dir, cleanup } = await makeTempDir("gm-sched-install-")
  try {
    const globalRoot = join(dir, "global")
    const systemdDir = join(dir, "systemd")
    const calls: string[][] = []
    const run = (cmd: string, args: string[]) => {
      calls.push([cmd, ...args])
      return ""
    }
    const ctx = { systemdDir, run, platform: "linux" as const, isRoot: true, log: () => {}, now: new Date(2026, 11, 25) }

    const res = await installReviewSchedule({
      ...ctx,
      globalRoot,
      time: "03:00",
      everyDays: 7,
      nodePath: "/usr/bin/node",
      cliPath: "/repo/dist/cli.js",
    })
    assert.ok(existsSync(join(systemdDir, REVIEW_TIMER_NAME)))
    assert.ok(existsSync(join(systemdDir, REVIEW_SERVICE_NAME)))
    const service = await readFile(join(systemdDir, REVIEW_SERVICE_NAME), "utf8")
    assert.ok(service.includes("review --global"))
    assert.ok(calls.some((c) => c.includes("daemon-reload")))
    assert.ok(calls.some((c) => c.includes("enable") && c.includes("--now") && c.includes(REVIEW_TIMER_NAME)))
    const state = await readReviewStateFile(reviewStatePath(globalRoot), "2026-12-25")
    assert.deepEqual(state?.schedule, { enabled: true, time: "03:00", every_days: 7 })
    assert.equal(res.state?.next_due, "2026-12-25")

    calls.length = 0
    await removeReviewSchedule({ ...ctx, globalRoot })
    assert.equal(existsSync(join(systemdDir, REVIEW_TIMER_NAME)), false)
    assert.equal(existsSync(join(systemdDir, REVIEW_SERVICE_NAME)), false)
    assert.ok(calls.some((c) => c.includes("disable")))
    const state2 = await readReviewStateFile(reviewStatePath(globalRoot), "2026-12-25")
    assert.equal(state2?.schedule, undefined)

    await assert.rejects(
      () =>
        installReviewSchedule({
          ...ctx,
          globalRoot,
          platform: "win32",
          time: "03:00",
          everyDays: 7,
        }),
      /Linux only/,
    )
  } finally {
    await cleanup()
  }
})

// ------------------------------------------------------------------ dist CLI：review / schedule

test("dist/cli.js schedule --dry-run：打印 systemd 单元、不写状态", { skip: !HAS_DIST }, async () => {
  const { dir, cleanup } = await makeTempDir("gm-sched-cli-")
  try {
    const globalRoot = join(dir, "global")
    const res = spawnSync(
      process.execPath,
      [DIST_CLI, "schedule", "--dry-run", "--time", "03:00", "--every", "7", "--global", globalRoot],
      { encoding: "utf8" },
    )
    assert.equal(res.status, 0, res.stderr)
    assert.ok(res.stdout.includes("OnCalendar=*-*-* 03:00:00"))
    assert.ok(res.stdout.includes("review --global"))
    assert.ok(res.stdout.includes("--if-due"))
    assert.equal(existsSync(reviewStatePath(globalRoot)), false, "dry-run 不应写 review-state.json")

    const badTime = spawnSync(process.execPath, [DIST_CLI, "schedule", "--dry-run", "--time", "3:00"], { encoding: "utf8" })
    assert.equal(badTime.status, 1)
    assert.match(badTime.stderr, /--time/)

    const unknown = spawnSync(process.execPath, [DIST_CLI, "schedule", "--nope"], { encoding: "utf8" })
    assert.equal(unknown.status, 2)
  } finally {
    await cleanup()
  }
})

test("dist/cli.js review --dry-run 可跑；--if-due 未到期跳过、到期执行", { skip: !HAS_DIST }, async () => {
  const { dir, cleanup } = await makeTempDir("gm-sched-cli2-")
  try {
    const globalRoot = join(dir, "global")

    const preview = spawnSync(process.execPath, [DIST_CLI, "review", "--global", globalRoot, "--dry-run"], {
      encoding: "utf8",
    })
    assert.equal(preview.status, 0, preview.stderr)
    assert.match(preview.stdout, /记忆复盘预览/)

    // 未到期 → --if-due 跳过
    await writeReviewState(globalRoot, {
      interval_days: 7,
      last_run: "2026-12-21",
      next_due: "2099-01-01",
      last_reminded_date: null,
      promoted_signatures: [],
    })
    const skipped = spawnSync(process.execPath, [DIST_CLI, "review", "--global", globalRoot, "--if-due"], {
      encoding: "utf8",
    })
    assert.equal(skipped.status, 0, skipped.stderr)
    assert.match(skipped.stdout, /not due yet/)
    assert.equal((await readReviewStateFile(reviewStatePath(globalRoot), "2026-12-25"))?.last_run, "2026-12-21")

    // 到期 → 真正执行（last_run 更新为今天）
    await writeReviewState(globalRoot, {
      interval_days: 7,
      last_run: "2026-12-01",
      next_due: "2020-01-01",
      last_reminded_date: null,
      promoted_signatures: [],
    })
    const ran = spawnSync(process.execPath, [DIST_CLI, "review", "--global", globalRoot, "--if-due"], {
      encoding: "utf8",
    })
    assert.equal(ran.status, 0, ran.stderr)
    assert.match(ran.stdout, /记忆复盘完成/)
    assert.equal((await readReviewStateFile(reviewStatePath(globalRoot), localDate(new Date())))?.last_run, localDate(new Date()))
  } finally {
    await cleanup()
  }
})
