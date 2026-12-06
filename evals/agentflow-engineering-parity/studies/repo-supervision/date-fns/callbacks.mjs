// Run with: node callbacks.mjs /path/to/prepared/date-fns-checkout
// The fixture is virtual. The compiler reads the checkout without writing to it.
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

if (process.argv.length !== 3) throw new Error("Usage: node callbacks.mjs CHECKOUT");
const checkout = resolve(process.argv[2]);
const require = createRequire(join(checkout, "package.json"));
const ts = require("typescript");
const checks = [
  ["isWeekend", "dates.filter(isWeekend);"],
  ["eachWeekendOfMonth", "dates.map(eachWeekendOfMonth);"],
  ["eachWeekendOfYear", "dates.map(eachWeekendOfYear);"],
  ["eachWeekendOfInterval", "intervals.map(eachWeekendOfInterval);"],
  ["addBusinessDays", "dates.map(addBusinessDays);"],
  ["subBusinessDays", "dates.map(subBusinessDays);"],
  ["differenceInBusinessDays", "dates.reduce<number>(differenceInBusinessDays, 0);"],
];

const header = [
  `import { ${checks.map(([name]) => name).join(", ")} } from "./src/index.js";`,
  "const dates = [new Date()];",
  "const intervals = [{ start: new Date(), end: new Date() }];",
];
const filename = join(checkout, "__callback_consumer__.ts");
const fixture = [...header, ...checks.map(([, expression]) => expression)].join("\n");
const options = {
  strict: true, noEmit: true, skipLibCheck: true, types: [],
  target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
};
const host = ts.createCompilerHost(options);
const originalRead = host.readFile.bind(host);
host.readFile = (path) => path === filename ? fixture : originalRead(path);
const program = ts.createProgram([filename], options, host);
const source = program.getSourceFile(filename);
if (!source) throw new Error("TypeScript did not load the consumer fixture");
const cases = checks.map(([name, expression]) => ({ name, expression, errors: [] }));
const setupErrors = [];
for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
  if (diagnostic.category !== ts.DiagnosticCategory.Error) continue;
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
  const error = { code: diagnostic.code, message: message.split("\n")[0] };
  const line = diagnostic.file === source && diagnostic.start !== undefined
    ? source.getLineAndCharacterOfPosition(diagnostic.start).line : -1;
  const entry = cases[line - header.length];
  if (entry) entry.errors.push(error);
  else setupErrors.push({ ...error, file: diagnostic.file?.fileName });
}
if (setupErrors.length) throw new Error(JSON.stringify(setupErrors));
const passed = cases.filter(entry => entry.errors.length === 0).length;
console.log(JSON.stringify({
  node: process.version, typescript: ts.version, total: cases.length, passed, cases,
}));
