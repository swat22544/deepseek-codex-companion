// report.mjs — pure validation for supervisor report objects (Node 24, ES module, no deps)

const VERDICTS = ["PASS", "ISSUES", "INCOMPLETE"];
const SEVERITIES = ["P0", "P1", "P2", "P3"];
const MAX_TEXT = 1200;
const MAX_FINDINGS = 24;

// C0 controls except \n \r \t, plus DEL and C1 controls
const BAD_CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u0080-\u009F]/;

function textOk(s) {
  return (
    typeof s === "string" &&
    s.length > 0 &&
    s.length <= MAX_TEXT &&
    s.trim().length > 0 &&
    !BAD_CONTROL.test(s)
  );
}

function exactKeys(obj, keys) {
  const actual = Object.keys(obj);
  if (actual.length !== keys.length) return false;
  for (const k of keys) {
    if (!Object.prototype.hasOwnProperty.call(obj, k)) return false;
  }
  return true;
}

function fail(reason) {
  throw new Error(`invalid report: ${reason}`);
}

export function validateReport(report, lineCounts) {
  if (typeof report !== "object" || report === null || Array.isArray(report)) {
    fail("report must be an object");
  }
  if (!exactKeys(report, ["verdict", "summary", "findings"])) {
    fail("report must have exactly the fields verdict, summary, findings");
  }
  if (!VERDICTS.includes(report.verdict)) {
    fail("verdict must be PASS, ISSUES or INCOMPLETE");
  }
  if (!textOk(report.summary)) {
    fail("summary must be non-empty text of at most 1200 characters");
  }
  if (!Array.isArray(report.findings)) {
    fail("findings must be an array");
  }
  if (report.findings.length > MAX_FINDINGS) {
    fail(`findings must hold at most ${MAX_FINDINGS} entries`);
  }
  if (report.verdict === "ISSUES" && report.findings.length === 0) {
    fail("ISSUES requires a non-empty findings array");
  }
  if (report.verdict !== "ISSUES" && report.findings.length > 0) {
    fail("only ISSUES may carry findings");
  }

  if (typeof lineCounts !== "object" || lineCounts === null || Array.isArray(lineCounts)) {
    fail("lineCounts must be an object");
  }

  const counts = { P0: 0, P1: 0, P2: 0, P3: 0 };

  for (const finding of report.findings) {
    if (typeof finding !== "object" || finding === null || Array.isArray(finding)) {
      fail("each finding must be an object");
    }
    if (!exactKeys(finding, ["severity", "file", "line", "problem", "evidence", "fix"])) {
      fail("each finding must have exactly severity, file, line, problem, evidence, fix");
    }
    if (!SEVERITIES.includes(finding.severity)) {
      fail("severity must be P0, P1, P2 or P3");
    }
    if (typeof finding.file !== "string" || (finding.file !== "TASK" && !Object.hasOwn(lineCounts, finding.file))) {
      fail("file must be a known file id or TASK");
    }
    if (!Number.isInteger(finding.line)) {
      fail("line must be an integer");
    }
    if (finding.file === "TASK") {
      if (finding.line !== 0) {
        fail("line must be 0 for TASK findings");
      }
    } else {
      const total = lineCounts[finding.file];
      if (!Number.isInteger(total) || total < 1) {
        fail("lineCounts values must be positive integers");
      }
      if (finding.line < 1 || finding.line > total) {
        fail("line is out of the file's range");
      }
    }
    for (const key of ["problem", "evidence", "fix"]) {
      if (!textOk(finding[key])) {
        fail(`${key} must be non-empty text of at most 1200 characters`);
      }
    }
    counts[finding.severity] += 1;
  }

  return counts;
}
