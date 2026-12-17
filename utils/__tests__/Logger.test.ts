// 三轮闭环 R1：生产日志单行封顶——超长行截断标注，短行原样。
import { MAX_LOG_LINE_CHARS, truncateLogLine } from "../Logger";

jest.mock("expo-file-system", () => ({
  File: class {},
  Paths: { cache: "/cache" },
}));

describe("truncateLogLine", () => {
  it("short line unchanged", () => {
    expect(truncateLogLine("hello")).toBe("hello");
    const exact = "x".repeat(MAX_LOG_LINE_CHARS);
    expect(truncateLogLine(exact)).toBe(exact);
  });

  it("oversized line truncated with original overflow noted", () => {
    const line = "y".repeat(MAX_LOG_LINE_CHARS + 100);
    const out = truncateLogLine(line);
    expect(out.startsWith("y".repeat(MAX_LOG_LINE_CHARS))).toBe(true);
    expect(out).toContain("[truncated 100 chars]");
    expect(out.length).toBeLessThan(line.length);
  });
});
