/**
 * `owb skill install` 的落点回归。
 *
 * 为什么需要：这条命令原先靠一张写死的四项白名单（claude/codex/cursor/opencode）
 * 决定装到哪，`--to` 遇到别的名字直接报错——于是 Kimi / Qwen / iFlow / Gemini
 * 这些后出的 agent 一个都覆盖不到，而 OpenCode 那条路径本身还是错的（全局技能
 * 在 ~/.config/opencode/skills/，不在 ~/.opencode/skills/），检测到了也是白装。
 * 改成「已知表 + 目录扫描 + 未知名字回退」三层之后，正确性全落在路径拼接上，
 * 而路径拼接恰恰是没有编译期保护、跨平台还会分叉的那类代码。
 *
 * 全部用伪造的 HOME 跑真 CLI 子进程——测的就是用户真敲的那条命令。
 * 运行：node owb-daemon/tests/skill_install_test.js
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeChecker } from "./kit.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(__dirname, "../src/cli.js");
const SKILL_SRC = path.resolve(__dirname, "../../owb-skills/owb");

const { check, summarize } = makeChecker();

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "owb-skill-test-"));

/** 造一个伪 HOME，dirs 是相对它的目录列表。 */
function fakeHome(name, dirs = []) {
  const home = path.join(ROOT, name);
  for (const d of dirs) fs.mkdirSync(path.join(home, ...d.split("/")), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  return home;
}

/** 在指定 HOME（和可选 cwd）下跑一次 CLI。 */
function owb(home, args, cwd) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: cwd || ROOT,
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  return { code: r.status, out: r.stdout || "", err: r.stderr || "" };
}

const installed = (base, rel) => fs.existsSync(path.join(base, ...rel.split("/"), "SKILL.md"));

// ---------------------------------------------------------------------------
// 1. 检测：已知表 + XDG + 目录扫描
// ---------------------------------------------------------------------------
{
  // .crush 和 .config/goose 是 owb 不认识的名字，但已经有 skills/ 目录——这正是
  // 「新 agent 不用等 owb 发版」那一层要覆盖的情况。.ssh 没有 skills/，不该被碰。
  const home = fakeHome("detect", [
    ".claude", ".kimi", ".config/opencode", ".crush/skills", ".config/goose/skills", ".ssh",
  ]);
  const r = owb(home, ["skill", "install"]);

  check("已知 agent：Claude / Kimi 都装到", installed(home, ".claude/skills/owb") && installed(home, ".kimi/skills/owb"));
  check("OpenCode 走 XDG：装进 ~/.config/opencode/skills/", installed(home, ".config/opencode/skills/owb"));
  check("OpenCode 不再装到错误的 ~/.opencode/", !fs.existsSync(path.join(home, ".opencode")));
  check("扫描发现的未知 agent（~/.crush/skills）也装到", installed(home, ".crush/skills/owb"));
  check("扫描也覆盖 ~/.config/<tool>/skills（goose）", installed(home, ".config/goose/skills/owb"));
  check("没有 skills/ 的目录不被当成 agent（~/.ssh）", !fs.existsSync(path.join(home, ".ssh", "skills")));
  check("references 一起装过去（不是只搬 SKILL.md）",
    fs.readdirSync(path.join(home, ".claude/skills/owb/references")).length ===
    fs.readdirSync(path.join(SKILL_SRC, "references")).length);
  check("装完退出码为 0", r.code === 0, `code=${r.code} ${r.err}`);
}

// ---------------------------------------------------------------------------
// 2. Cursor：只有项目级，用户级不该留下一份没人读的副本
// ---------------------------------------------------------------------------
{
  const home = fakeHome("cursor", [".cursor", ".claude"]);
  const r = owb(home, ["skill", "install"]);
  check("Cursor 用户级不装", !fs.existsSync(path.join(home, ".cursor", "skills")));
  check("Cursor 会提示改用 --project", /--project/.test(r.out), r.out.trim());
}

// ---------------------------------------------------------------------------
// 3. --to：认不出的名字回退 ~/.<name>/skills/，而不是报错挡住
// ---------------------------------------------------------------------------
{
  const home = fakeHome("to-unknown", []);
  const r = owb(home, ["skill", "install", "--to", "kimi,windsurf"]);
  check("--to 未知 agent 不再报错", r.code === 0, `code=${r.code} ${r.err}`);
  check("--to 未知 agent 回退 ~/.<name>/skills/",
    installed(home, ".kimi/skills/owb") && installed(home, ".windsurf/skills/owb"));
}

// ---------------------------------------------------------------------------
// 4. --to 的值会被拼进路径，不能让它穿越目录
// ---------------------------------------------------------------------------
{
  const home = fakeHome("traversal", []);
  const r = owb(home, ["skill", "install", "--to", "../../evil"]);
  check("--to 路径穿越被拒", r.code === 2, `code=${r.code}`);
  check("--to 路径穿越没有落盘", !fs.existsSync(path.join(ROOT, "evil")) && !fs.existsSync(path.join(home, "..", "evil", "skills")));
}

// ---------------------------------------------------------------------------
// 5. ~/.agents 是共用目录：装了它就别再装 Codex / Gemini 自己的，否则同一个
//    skill 会被同一个 agent 加载两遍
// ---------------------------------------------------------------------------
{
  const home = fakeHome("agents-alias", [".agents", ".codex", ".gemini", ".claude"]);
  owb(home, ["skill", "install"]);
  check("~/.agents/skills 装到", installed(home, ".agents/skills/owb"));
  check("Codex 自己的目录被跳过（别名去重）", !fs.existsSync(path.join(home, ".codex", "skills")));
  check("Gemini 自己的目录被跳过（别名去重）", !fs.existsSync(path.join(home, ".gemini", "skills")));
  check("不别名到 .agents 的 Claude 照常装", installed(home, ".claude/skills/owb"));
}

// ---------------------------------------------------------------------------
// 6. 一个 agent 都检测不到时回退 Claude——报错要求「先装 agent」会挡住
//    「先装 owb 再装 agent」这个完全正常的顺序
// ---------------------------------------------------------------------------
{
  const home = fakeHome("empty", []);
  const r = owb(home, ["skill", "install"]);
  check("空 HOME 回退 Claude Code", installed(home, ".claude/skills/owb"), r.out.trim());
  check("空 HOME 不算失败", r.code === 0, `code=${r.code}`);
}

// ---------------------------------------------------------------------------
// 7. --project：落到 cwd 下各 agent 的项目级目录（OpenCode 在这里是 .opencode）
// ---------------------------------------------------------------------------
{
  const home = fakeHome("proj-home", []);
  const proj = path.join(ROOT, "proj");
  fs.mkdirSync(proj, { recursive: true });
  const r = owb(home, ["skill", "install", "--project", "--to", "claude,cursor,opencode"], proj);
  check("--project 装进当前项目", installed(proj, ".claude/skills/owb"), r.out.trim());
  check("--project 下 Cursor 是可以装的", installed(proj, ".cursor/skills/owb"));
  check("--project 下 OpenCode 用 .opencode/ 而不是 .config/", installed(proj, ".opencode/skills/owb"));
  check("--project 不碰 HOME", !fs.existsSync(path.join(home, ".claude")));
}

// ---------------------------------------------------------------------------
// 8. --link / 复制互换。关键不变量：复制那次必须先摘掉软链接，否则 cpSync 会
//    顺着链接写回 npm 包里的 skill 源。
// ---------------------------------------------------------------------------
{
  const home = fakeHome("link", [".claude"]);
  const dest = path.join(home, ".claude", "skills", "owb");
  const srcFiles = fs.readdirSync(SKILL_SRC).sort().join(",");

  const r1 = owb(home, ["skill", "install", "--link"]);
  const isLink = fs.lstatSync(dest).isSymbolicLink();
  // 建不了软链接的环境（Windows 未开开发者模式等）会退回复制，那是设计好的行为
  check("--link 要么建成软链接、要么明说退回复制",
    isLink || /copying instead/.test(r1.out), r1.out.trim());
  check("--link 之后 SKILL.md 仍读得到", installed(home, ".claude/skills/owb"));

  const r2 = owb(home, ["skill", "install"]);
  check("复制那次把软链接换成了真目录", !fs.lstatSync(dest).isSymbolicLink(), r2.out.trim());
  check("复制没有顺着软链接写穿到包里的 skill 源",
    fs.readdirSync(SKILL_SRC).sort().join(",") === srcFiles &&
    fs.existsSync(path.join(SKILL_SRC, "SKILL.md")));

  owb(home, ["skill", "install", "--link", "--to", "claude"]);
  check("真目录也能换回软链接",
    fs.lstatSync(dest).isSymbolicLink() || !isLink, "link -> copy -> link");
}

// ---------------------------------------------------------------------------
// 9. print / path / 未知子命令
// ---------------------------------------------------------------------------
{
  const home = fakeHome("print", []);
  const p = owb(home, ["skill", "print"]);
  check("skill print 打出的是带 frontmatter 的 SKILL.md",
    p.code === 0 && p.out.replace(/\r\n/g, "\n").startsWith("---\nname: owb\n"), p.out.slice(0, 40));
  check("skill print 是全文，不是截断",
    p.out.length === fs.readFileSync(path.join(SKILL_SRC, "SKILL.md"), "utf8").length);

  const q = owb(home, ["skill", "path"]);
  check("skill path 指向真实存在的 skill 源", fs.existsSync(path.join(q.out.trim(), "SKILL.md")), q.out.trim());

  const bad = owb(home, ["skill", "frobnicate"]);
  check("未知子命令报用法错误", bad.code === 2 && /install \/ path \/ print/.test(bad.err), bad.err.trim());
}

fs.rmSync(ROOT, { recursive: true, force: true });
process.exit(summarize());
