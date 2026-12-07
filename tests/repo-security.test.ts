import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

/**
 * 开源仓库安全守门测试：
 * 1. 确保 .gitignore 明确忽略本地敏感配置与会话文件（.env、.env.*、*session*.json、*.har）
 * 2. 确保 Git 跟踪文件中绝不包含真实钉钉文档 nodeId 链接、私有内网 IP 地址或未提交的 .env.local
 */
describe("open-source repository security guardrails", () => {
  it("ignores local env files, web sessions, and HAR captures in .gitignore", () => {
    const gitignore = fs.readFileSync(path.join(REPO_ROOT, ".gitignore"), "utf8");
    expect(gitignore).toMatch(/^\.env$/m);
    expect(gitignore).toMatch(/^\.env\.\*$/m);
    expect(gitignore).toMatch(/^\*session\*\.json$/m);
    expect(gitignore).toMatch(/^\*\.har$/m);
  });

  it("never tracks .env.local or leaks real DingTalk node URLs / private LAN IPs in tracked files", () => {
    const trackedRaw = execFileSync("git", ["ls-files", "-z"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    const trackedFiles = trackedRaw.split("\0").filter(Boolean);

    // 禁止任何本地 .env 敏感文件进入 Git 索引（仅允许 .env.example）
    const forbiddenEnvFiles = trackedFiles.filter(
      (f) => /(?:^|\/)\.env(?:\..+)?$/.test(f) && !f.endsWith(".env.example"),
    );
    expect(forbiddenEnvFiles).toEqual([]);

    const realDingTalkNodeUrlRe =
      /https?:\/\/alidocs\.dingtalk\.com\/i\/nodes\/([A-Za-z0-9_-]{20,})/g;
    const privateLanUrlRe =
      /https?:\/\/(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})(?::\d+)?/g;

    const violations: string[] = [];
    for (const relPath of trackedFiles) {
      // 跳过二进制文件与本安全测试文件自身（含正则示例）
      if (relPath === "tests/repo-security.test.ts") {
        continue;
      }
      const absPath = path.join(REPO_ROOT, relPath);
      if (!fs.existsSync(absPath)) {
        continue;
      }
      const content = fs.readFileSync(absPath, "utf8");

      for (const match of content.matchAll(realDingTalkNodeUrlRe)) {
        const nodeId = match[1] ?? "";
        // 允许测试中以 node 开头或 fake/mock 命名的合成 ID，拦截真实钉钉 32 位随机 nodeId
        if (!/^(?:node|fake|mock|test)/i.test(nodeId)) {
          violations.push(`${relPath}: suspected real DingTalk node URL (${nodeId.slice(0, 8)}...)`);
        }
      }

      for (const match of content.matchAll(privateLanUrlRe)) {
        violations.push(`${relPath}: private LAN URL (${match[0]})`);
      }
    }

    expect(violations).toEqual([]);
  });
});
