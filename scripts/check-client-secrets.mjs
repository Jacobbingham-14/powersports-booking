// ============================================================
// Fail the build if secret material reaches client code.
//
// apps/site ships to browsers verbatim — no bundler, no tree
// shaking, no chance to catch it later. The publishable key is
// meant to be there; a service-role key, a Stripe secret key or a
// webhook signing secret is not.
//
// Comments are stripped before scanning, because the file that most
// needs to warn "never put the service_role key here" would
// otherwise be the file that fails the check.
// ============================================================
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../apps/site', import.meta.url));

const PATTERNS = [
  // Supabase service-role key: a JWT whose payload names the role,
  // or the newer sb_secret_ form.
  { name: 'Supabase service-role key', re: /\bsb_secret_[A-Za-z0-9_-]{10,}/ },
  { name: 'JWT-shaped credential', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/ },
  { name: 'Stripe secret key', re: /\bsk_(?:live|test)_[A-Za-z0-9]{10,}/ },
  { name: 'Stripe restricted key', re: /\brk_(?:live|test)_[A-Za-z0-9]{10,}/ },
  { name: 'Stripe webhook secret', re: /\bwhsec_[A-Za-z0-9]{10,}/ },
  // The identifier itself, in live code rather than in prose.
  { name: 'service_role reference', re: /service_role|SUPABASE_SERVICE_ROLE/ },
];

/**
 * Blank out comments while KEEPING newlines, so reported line
 * numbers still point at the real line in the real file.
 */
function stripComments(source, ext) {
  const blank = (match) => match.replace(/[^\n]/g, ' ');
  if (ext === '.html') {
    return source.replace(/<!--[\s\S]*?-->/g, blank);
  }
  return source
    .replace(/\/\*[\s\S]*?\*\//g, blank)
    .replace(/(^|[^:])\/\/.*$/gm, (m, lead) => lead + ' '.repeat(m.length - lead.length));
}

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* walk(path);
    else yield path;
  }
}

const findings = [];
for (const path of walk(ROOT)) {
  const ext = extname(path);
  if (!['.js', '.html', '.css', '.json'].includes(ext)) continue;

  const code = stripComments(readFileSync(path, 'utf8'), ext);
  code.split('\n').forEach((line, index) => {
    for (const { name, re } of PATTERNS) {
      if (re.test(line)) {
        findings.push(`${path.replace(ROOT, 'apps/site')}:${index + 1}  ${name}`);
      }
    }
  });
}

if (findings.length) {
  console.error('Secret material found in client code:\n');
  findings.forEach((f) => console.error(`  ${f}`));
  console.error('\nThe publishable key belongs in apps/site/core/config.js.');
  console.error('Everything else belongs in Edge Function secrets or the operator app server env.');
  process.exit(1);
}

console.log('apps/site: no secret material in shipped code.');
