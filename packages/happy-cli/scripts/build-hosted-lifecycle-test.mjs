// Offline source integration build. Does not invoke Happy, Relay, native models or postinstall.
// The release build remains `pnpm --filter happy build` (pkgroll exports).
import { createRequire } from 'node:module';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
const require = createRequire(import.meta.url);
const output = resolve(process.argv[2] ?? '.hosted-lifecycle-test');
mkdirSync(output, { recursive: true });
const files = [
  { src: '../src/api/encryption.ts', out: 'encryption.cjs' },
  ...['hostedPlatform', 'hostedDotState', 'hostedDotStorage', 'hostedRelayReconcile', 'hostedDotLifecycle', 'hostedDotAuthority', 'hostedDotAuthorityPublisher', 'hostedDotAdmission'].map(name => ({
    src: '../src/codex/' + name + '.ts',
    out: name + '.cjs',
  })),
];
for (const file of files) {
  const source = readFileSync(new URL(file.src, import.meta.url), 'utf8');
  const result = ts.transpileModule(source, { fileName: file.src, reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } });
  if (result.diagnostics?.some(d => d.category === ts.DiagnosticCategory.Error)) throw Error(ts.formatDiagnosticsWithColorAndContext(result.diagnostics, { getCanonicalFileName: f=>f, getCurrentDirectory:()=>process.cwd(), getNewLine:()=> '\n' }));
  const code = result.outputText.replace(/require\(["']zod["']\)/g, 'require('+JSON.stringify(require.resolve('zod'))+')')
    .replace(/require\(["']tweetnacl["']\)/g, 'require('+JSON.stringify(require.resolve('tweetnacl'))+')')
    .replace(/require\(["']@slopus\/happy-wire["']\)/g, 'require('+JSON.stringify(require.resolve('@slopus/happy-wire'))+')')
    .replace(/require\(["']happy-agent\/automation["']\)/g, 'require('+JSON.stringify(require.resolve('happy-agent/automation'))+')')
    .replace(/\bimport\.meta\.url\b/g, JSON.stringify(pathToFileURL(join(output, file.out)).href))
    .replace(/require\(["']\.\.\/api\/encryption["']\)/g, 'require("./encryption.cjs")')
    .replace(/require\(["']\.\/(hosted(?:Dot|Relay|Platform)\w*)["']\)/g, 'require("./$1.cjs")');
  writeFileSync(join(output, file.out), code);
}
console.log(output);
