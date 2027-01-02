// scripts/prerender-legal.mjs
//
// Après « vite build » : écrit une version STATIQUE (lisible sans JavaScript) des pages légales dans dist/.
//   dist/privacy/index.html, dist/terms/index.html, dist/mentions-legales/index.html
// Pourquoi : le site est une application React ; les robots de vérification de Google ne l'exécutent pas toujours
// et voyaient une page vide (« contenu insuffisant »). Le texte vient des MÊMES fichiers que les pages React
// (src/pages/*Page.jsx + src/lib/legal.js) : il n'y a rien à tenir à jour en double.
// React remplace ce contenu dès que l'application se charge.
//
// Usage (package.json) :  "build": "vite build && node scripts/prerender-legal.mjs"

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

const DIST = "dist";
const PAGES = [
  { route: "privacy",          file: "src/pages/PrivacyPolicyPage.jsx" },
  { route: "terms",            file: "src/pages/TermsOfServicePage.jsx" },
  { route: "mentions-legales", file: "src/pages/MentionsLegalesPage.jsx" },
];

if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/index.html introuvable : lance d'abord « vite build ».");
const template = readFileSync(join(DIST, "index.html"), "utf8");

// legal.js est chargé via une copie temporaire en .mjs (fonctionne que le projet soit en « module » ou non)
const tmp = join(tmpdir(), `legal-${Date.now()}.mjs`);
writeFileSync(tmp, readFileSync("src/lib/legal.js"));
const { L } = await import(pathToFileURL(tmp).href);

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const paragraphs = (text) =>
  String(text).split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("\n");

function loadContent(file) {
  const src = readFileSync(file, "utf8");
  const start = src.indexOf("const CONTENT = ") + "const CONTENT = ".length;
  const end = src.indexOf("export default function");
  if (start < "const CONTENT = ".length || end < 0) throw new Error(`CONTENT introuvable dans ${file}`);
  let literal = src.slice(start, end).trim();
  if (literal.endsWith(";")) literal = literal.slice(0, -1);
  return new Function("L", `return (${literal});`)(L);
}

const section = (c, lang) => `
<section lang="${lang}">
  <h1>${esc(c.title)}</h1>
  <p><em>${esc(c.updated)}</em></p>
  ${paragraphs(c.intro)}
  ${c.sections.map((s) => `<h2>${esc(s.h)}</h2>\n${paragraphs(s.b)}`).join("\n")}
</section>`;

const STYLE = `font-family:system-ui,-apple-system,'Segoe UI',sans-serif;background:#1B0E09;color:#F5EDE6;min-height:100vh;padding:48px 24px;line-height:1.7`;

// Zone « root » : le bloc statique de index.html (jusqu'à </main></div>) OU un <div id="root"></div> vide.
// (Vite déplace le <script> de l'application dans <head> : on ne s'appuie donc pas sur ce qui suit </div>.)
const ROOT_RE = /<div id="root">[\s\S]*?<\/main>\s*<\/div>|<div id="root">\s*<\/div>/;

let failed = 0;
for (const { route, file } of PAGES) {
  try {
    if (!ROOT_RE.test(template)) throw new Error('<div id="root"> introuvable dans dist/index.html');
    const CONTENT = loadContent(file);
    const body = `<main data-static><div style="max-width:760px;margin:0 auto">
<p><a href="/" style="color:#FFB27A">Vimen</a></p>
${section(CONTENT.en, "en")}
<hr style="border:0;border-top:1px solid #4a3128;margin:40px 0">
${section(CONTENT.fr, "fr")}
</div></main>`;

    let html = template
      .replace(ROOT_RE, () => `<div id="root">${body}</div>`)           // fonction : évite que « $ » soit interprété
      .replace(/<title>[\s\S]*?<\/title>/, () => `<title>${esc(CONTENT.en.title)} — Vimen</title>`);
    const canonical = `<link rel="canonical" href="https://vimen.app/${route}" />`;
    html = /<link rel="canonical"[^>]*>/.test(html)
      ? html.replace(/<link rel="canonical"[^>]*>/, () => canonical)
      : html.replace("</head>", () => `  ${canonical}\n</head>`);

    if (!html.includes(esc(CONTENT.en.sections[0].h))) throw new Error("le contenu n'a pas été injecté");
    mkdirSync(join(DIST, route), { recursive: true });
    writeFileSync(join(DIST, route, "index.html"), html);
    console.log(`✓ dist/${route}/index.html  (${CONTENT.en.sections.length} articles × 2 langues)`);
  } catch (err) {
    failed++;
    console.warn(`⚠ /${route} : page statique NON générée (${err.message}). Le site reste en ligne, mais cette page n'est pas lisible sans JavaScript.`);
  }
}
// On ne fait volontairement PAS échouer le déploiement : ces pages statiques sont un plus pour les robots, pas une condition du site.
if (failed) console.warn(`⚠ ${failed} page(s) statique(s) manquante(s) — voir les messages ci-dessus.`);