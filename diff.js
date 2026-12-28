// Parse a unified diff and return, per new-file path, the set of line numbers
// that were ADDED. Used to validate that an inline-comment anchor lands on a
// line that actually appears in the diff (Bitbucket rejects/misplaces others).

// Lines a hunk holds on each side, from its "@@ -a,b +c,d @@" header (a count left
// out means 1): [oldCount, newCount], or [0, 0] for a header that does not parse.
// While either count is left, a "+++ x" line is the added line "++ x", not a file header.
function hunkCounts(header) {
  const m = header.match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/);
  if (!m) return [0, 0];
  return [m[1] === undefined ? 1 : Number(m[1]), m[2] === undefined ? 1 : Number(m[2])];
}

function parseAddedLines(diff) {
  const added = new Map(); // path -> Set<lineNumber in new file>
  if (!diff) return added;

  let currentPath = null;
  let newLineNo = 0;
  let oldLeft = 0;
  let newLeft = 0;
  const lines = diff.split("\n");

  for (const line of lines) {
    if (line.startsWith("diff --git")) {
      oldLeft = 0;
      newLeft = 0;
      continue;
    }
    // New file marker: "+++ b/path/to/file" (or "+++ b/path\t...")
    if (line.startsWith("+++ ") && oldLeft <= 0 && newLeft <= 0) {
      let p = line.slice(4).trim();
      if (p === "/dev/null") {
        currentPath = null;
        continue;
      }
      if (p.startsWith("b/")) p = p.slice(2);
      // Strip a trailing tab-delimited timestamp if present.
      const tab = p.indexOf("\t");
      if (tab !== -1) p = p.slice(0, tab);
      currentPath = p;
      if (!added.has(currentPath)) added.set(currentPath, new Set());
      continue;
    }

    // Hunk header: "@@ -a,b +c,d @@"
    if (line.startsWith("@@")) {
      const m = line.match(/\+(\d+)/);
      newLineNo = m ? parseInt(m[1], 10) : 0;
      [oldLeft, newLeft] = hunkCounts(line);
      continue;
    }

    if (line.startsWith("+")) newLeft -= 1;
    else if (line.startsWith("-")) oldLeft -= 1;
    else if (!line.startsWith("\\")) {
      oldLeft -= 1;
      newLeft -= 1;
    }

    if (currentPath === null) continue;

    // NB: no "+++" guard here. The file header form is "+++ b/path" (with the
    // space) and is handled above; a bare "+++..." is a real added line whose
    // content starts with "++" — e.g. "++i;" in C-like code. Skipping those
    // dropped the line AND desynchronised every line number after it.
    if (line.startsWith("+")) {
      added.get(currentPath).add(newLineNo);
      newLineNo += 1;
    } else if (line.startsWith("-")) {
      // removed line — does not advance the new-file counter
    } else if (line.startsWith("\\")) {
      // "\ No newline at end of file"
    } else {
      // context line
      newLineNo += 1;
    }
  }

  return added;
}

// Parse a unified diff into hunks with their text, for scans that need nearby
// lines and not just line numbers: [{ path, lines: [{ kind, text, line }] }].
// kind is "+", "-" or " "; line is the new-file line number (null for removed
// lines). Hunks of deleted files are skipped — there is nothing new to scan.
function parseHunks(diff) {
  const hunks = [];
  if (!diff) return hunks;

  let currentPath = null;
  let hunk = null;
  let newLineNo = 0;
  let oldLeft = 0;
  let newLeft = 0;

  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ") && oldLeft <= 0 && newLeft <= 0) {
      let p = line.slice(4).trim();
      if (p.startsWith("b/")) p = p.slice(2);
      const tab = p.indexOf("\t");
      if (tab !== -1) p = p.slice(0, tab);
      currentPath = p === "/dev/null" ? null : p;
      hunk = null;
      continue;
    }
    if (line.startsWith("diff --git")) {
      currentPath = null;
      hunk = null;
      oldLeft = 0;
      newLeft = 0;
      continue;
    }
    if (line.startsWith("@@")) {
      const m = line.match(/\+(\d+)/);
      newLineNo = m ? parseInt(m[1], 10) : 0;
      [oldLeft, newLeft] = hunkCounts(line);
      hunk = currentPath === null ? null : { path: currentPath, lines: [] };
      if (hunk) hunks.push(hunk);
      continue;
    }
    if (line.startsWith("+")) newLeft -= 1;
    else if (line.startsWith("-")) oldLeft -= 1;
    else if (!line.startsWith("\\")) {
      oldLeft -= 1;
      newLeft -= 1;
    }
    if (!hunk) continue;

    // Same "+++" caveat as parseAddedLines: inside a hunk, "+..." is an added line.
    if (line.startsWith("+")) {
      hunk.lines.push({ kind: "+", text: line.slice(1), line: newLineNo });
      newLineNo += 1;
    } else if (line.startsWith("-")) {
      hunk.lines.push({ kind: "-", text: line.slice(1), line: null });
    } else if (line.startsWith("\\")) {
      // "\ No newline at end of file"
    } else {
      hunk.lines.push({ kind: " ", text: line.slice(1), line: newLineNo });
      newLineNo += 1;
    }
  }

  return hunks;
}

// --- diff splitting --------------------------------------------------------
// Reviewing a large PR one file at a time beats truncating it mid-hunk, so the
// server pages the diff at file boundaries instead of slicing bytes.

// Split a unified diff into per-file chunks: [{ path, text }].
function splitDiffByFile(diff) {
  if (!diff) return [];
  const out = [];
  const lines = String(diff).split("\n");
  let buf = [];
  let path = null;

  const flush = () => {
    if (buf.length) out.push({ path: path || "(unknown)", text: buf.join("\n") });
    buf = [];
    path = null;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flush();
      // "diff --git a/foo b/foo" -> prefer the b/ side (new path)
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      path = m ? m[2] : line.slice("diff --git ".length);
    } else if (path === null && line.startsWith("+++ ")) {
      let p = line.slice(4).trim();
      if (p.startsWith("b/")) p = p.slice(2);
      const tab = p.indexOf("\t");
      path = tab === -1 ? p : p.slice(0, tab);
    }
    buf.push(line);
  }
  flush();
  return out;
}

// Group per-file chunks into pages no larger than maxChars.
// Returns [{ page, paths, text, chars }] (1-based page numbers).
function chunkDiff(diff, maxChars) {
  // A missing/garbage cap used to make every size comparison false, silently
  // yielding one unbounded page — the exact opposite of what the caller wanted.
  if (!Number.isFinite(maxChars) || maxChars <= 0) {
    throw new TypeError(`chunkDiff: maxChars must be a positive number, got ${maxChars}`);
  }

  const files = splitDiffByFile(diff);
  const pages = [];
  let cur = { paths: [], parts: [], chars: 0 };

  const push = () => {
    if (!cur.parts.length) return;
    pages.push({ page: pages.length + 1, paths: cur.paths, text: cur.parts.join("\n"), chars: cur.chars });
    cur = { paths: [], parts: [], chars: 0 };
  };

  for (const f of files) {
    let text = f.text;
    if (text.length > maxChars) {
      // A single file bigger than a whole page: keep the head and say so.
      // Budget for the notice so the page still respects maxChars.
      const notice = `\n[...diff for ${f.path} truncated — use get_file_at_commit for the full file...]`;
      text = text.slice(0, Math.max(0, maxChars - notice.length)) + notice;
    }
    // parts are joined with "\n", so each part after the first adds one char.
    const cost = text.length + (cur.parts.length ? 1 : 0);
    if (cur.chars && cur.chars + cost > maxChars) push();
    cur.paths.push(f.path);
    cur.parts.push(text);
    cur.chars += cur.parts.length > 1 ? cost : text.length;
  }
  push();
  return pages;
}

module.exports = { parseAddedLines, parseHunks, splitDiffByFile, chunkDiff };
