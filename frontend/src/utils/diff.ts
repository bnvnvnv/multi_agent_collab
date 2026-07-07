/**
 * 极简逐行 diff（LCS 动态规划），用于版本冲突时并排展示"我的改动 vs 服务器新版"。
 * 不引第三方库；超大文本退化为逐行集合比较，避免 O(n*m) 内存爆炸。
 */

export interface DiffLine {
  /** same=两边一致；del=仅在我的版本（我的改动）；add=仅在服务器版本（服务器新增） */
  type: 'same' | 'del' | 'add';
  text: string;
}

/** mine vs server 的逐行 diff：del 属于 mine 独有，add 属于 server 独有 */
export function diffLines(mine: string, server: string): DiffLine[] {
  const a = mine.split('\n');
  const b = server.split('\n');
  const n = a.length;
  const m = b.length;

  // 超大文本兜底：不做 LCS，直接按"另一侧是否存在同样行"标记
  if (n * m > 400_000) {
    const setA = new Set(a);
    const setB = new Set(b);
    const out: DiffLine[] = [];
    for (const line of a) out.push({ type: setB.has(line) ? 'same' : 'del', text: line });
    for (const line of b) if (!setA.has(line)) out.push({ type: 'add', text: line });
    return out;
  }

  // dp[i][j] = a[i:] 与 b[j:] 的最长公共子序列长度
  const dp: Int32Array[] = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: 'same', text: a[i] });
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      out.push({ type: 'del', text: a[i] });
      i++;
    } else {
      out.push({ type: 'add', text: b[j] });
      j++;
    }
  }
  while (i < n) out.push({ type: 'del', text: a[i++] });
  while (j < m) out.push({ type: 'add', text: b[j++] });
  return out;
}
