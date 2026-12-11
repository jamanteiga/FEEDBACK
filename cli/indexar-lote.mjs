#!/usr/bin/env node
// Indexado por lotes SIN abrir la ventana: arranca la propia app en un Chrome oculto, le entrega los ficheros del disco
// y guarda el resultado como proyecto cifrado (.fbp) que luego importas en tu navegador («Datos y copias» → Importar).
// Sirve para una UNIDAD COMPLETA (D:), varias carpetas a la vez o una sola, sin elegir carpeta a carpeta.
// Todo es local: servidor en 127.0.0.1, sin red externa. Requisitos: Node 18+, Google Chrome o Edge y `npm i playwright-core`.
//
// Uso: node cli/indexar-lote.mjs <origen1> [origen2 …] <salida.fbp> --clave=CONTRASEÑA(≥6) [opciones]
//   --simular         solo cuenta ficheros y tamaño por tipo (no indexa nada)
//   --originales      guarda también los originales dentro del .fbp (pesa mucho)
//   --excluir=a,b     nombres de carpeta o trozos de ruta a saltar, además de las del sistema
//   --tipos=pdf,docx  solo esos tipos (por defecto, todos los admitidos)
//   --max-mb=400      salta ficheros más grandes que N MB
//   --lote=150        ficheros por lote (también se corta a ~1,5 GB por lote)
//   --reiniciar       olvida el progreso anterior y empieza de cero
//   --chrome=ruta  --sin-sandbox  --puerto=47631
// Se puede interrumpir (Ctrl+C) y volver a ejecutar: continúa donde lo dejó (guarda el progreso junto a la salida).
import { createServer } from 'node:http';
import { readFile, readdir, stat, writeFile, rm, mkdir } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { extname, join, resolve, dirname, sep } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
const args = process.argv.slice(2), pos = args.filter(a => !a.startsWith('--')), opt = Object.fromEntries(args.filter(a => a.startsWith('--')).map(a => { const [k, ...v] = a.slice(2).split('='); return [k, v.join('=') || true]; }));
if (pos.length < 2 || (!opt.clave && !opt.simular) || (!opt.simular && String(opt.clave).length < 6)) { console.error('Uso: node cli/indexar-lote.mjs <unidad o carpeta> [más carpetas…] <salida.fbp> --clave=CONTRASEÑA(≥6) [--simular] [--originales] [--excluir=a,b] [--tipos=pdf,docx] [--max-mb=400] [--lote=150] [--reiniciar]'); process.exit(2); }
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ALL = 'pdf eml msg doc docx docm xls xlsx xlsm ppt pptx pptm dwg dxf dgn txt csv md rtf html htm png jpg jpeg tif tiff bmp gif webp zip'.split(' ');
const EXT = new Set(opt.tipos && opt.tipos !== true ? String(opt.tipos).toLowerCase().split(',').map(s => s.trim().replace(/^\./, '')).filter(x => ALL.includes(x)) : ALL);
const SKIP = new Set(['$recycle.bin', 'system volume information', 'windows', 'windows.old', 'program files', 'program files (x86)', 'programdata', 'appdata', 'recovery', 'msocache', 'perflogs', 'config.msi', '$winreagent', 'found.000', 'node_modules', '.git', '.svn', '.cache', 'lost+found', 'proc', 'sys', 'dev']);
const extra = opt.excluir && opt.excluir !== true ? String(opt.excluir).toLowerCase().split(',').map(s => s.trim()).filter(Boolean) : [];
const MAXB = (Number(opt['max-mb']) || 400) * 1048576, BATCH = Math.max(1, Number(opt.lote) || 150), BATCH_BYTES = 1.5 * 1073741824;
const outFbp = resolve(pos.at(-1)), sources = pos.slice(0, -1).map(s => /^[A-Za-z]:?$/.test(s) ? s[0] + ':\\' : /^[A-Za-z]:$/.test(s) ? s + '\\' : resolve(s));
const progFile = outFbp + '.progreso.json', profile = join(homedir(), '.feedback-lote', 'perfil');

// ---- recorrido del disco (sin límites del navegador) ----
const skipped = { grandes: 0, sinPermiso: [], sistema: 0 }, found = [];
async function walk(d, depth = 0) {
  let ents; try { ents = await readdir(d, { withFileTypes: true }); } catch (e) { skipped.sinPermiso.push(d); return; }
  for (const e of ents) {
    const p = join(d, e.name), low = e.name.toLowerCase();
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) { if ((depth < 2 && SKIP.has(low)) || low.startsWith('$') || ['node_modules', '.git', '.svn', '.cache'].includes(low) || extra.some(x => low === x || p.toLowerCase().includes(x))) { skipped.sistema++; continue; } await walk(p, depth + 1); }
    else if (EXT.has(extname(e.name).slice(1).toLowerCase())) {
      if (extra.some(x => p.toLowerCase().includes(x))) continue;
      try { const s = await stat(p); if (s.size > MAXB) { skipped.grandes++; continue; } if (s.size === 0) continue; found.push({ p, size: s.size, key: `${p}|${s.size}|${Math.round(s.mtimeMs)}`, ext: extname(e.name).slice(1).toLowerCase() }); } catch { skipped.sinPermiso.push(p); }
    }
  }
}
console.log(`Recorriendo: ${sources.join(' , ')} …`); for (const s of sources) { if (!existsSync(s)) { console.error(`No existe: ${s}`); process.exit(1); } await walk(s); }
const gb = b => (b / 1073741824).toFixed(2) + ' GB', total = found.reduce((n, f) => n + f.size, 0);
console.log(`\nAdmitidos: ${found.length} fichero(s), ${gb(total)}. Saltados: ${skipped.sistema} carpeta(s) de sistema/excluidas, ${skipped.grandes} fichero(s) > ${MAXB / 1048576} MB, ${skipped.sinPermiso.length} sin permiso.`);
const byExt = {}; for (const f of found) { const o = byExt[f.ext] ||= { n: 0, b: 0 }; o.n++; o.b += f.size; }
console.log(Object.entries(byExt).sort((a, b) => b[1].b - a[1].b).map(([k, v]) => `  .${k.padEnd(5)} ${String(v.n).padStart(7)}  ${gb(v.b)}`).join('\n'));
if (skipped.sinPermiso.length) console.log('Sin permiso (primeros 10):\n  ' + skipped.sinPermiso.slice(0, 10).join('\n  '));
if (opt.simular) { console.log('\n(Simulación: no se ha indexado nada. Quita --simular para empezar.)'); process.exit(0); }
if (!found.length) { console.error('No hay ficheros admitidos.'); process.exit(1); }

// ---- progreso reanudable ----
if (opt.reiniciar) { await rm(progFile, { force: true }); await rm(profile, { recursive: true, force: true }); }
let done = {}; try { done = JSON.parse(readFileSync(progFile, 'utf8')).done || {}; } catch { /* primera vez */ }
const todo = found.filter(f => !done[f.key]);
console.log(`Pendientes: ${todo.length} (ya hechos en ejecuciones anteriores: ${found.length - todo.length}).`);
const batches = []; { let cur = [], b = 0; for (const f of todo) { if (cur.length && (cur.length >= BATCH || b + f.size > BATCH_BYTES)) { batches.push(cur); cur = []; b = 0; } cur.push(f); b += f.size; } if (cur.length) batches.push(cur); }

// ---- servidor local + Chrome oculto con perfil persistente (el índice se conserva entre ejecuciones) ----
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.wasm': 'application/wasm', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
const srv = createServer(async (q, r) => { try { let u = decodeURIComponent(q.url.split('?')[0]); if (u.endsWith('/')) u += 'index.html'; const p = join(root, u); if (!p.startsWith(root)) throw 0; const b = await readFile(p); r.writeHead(200, { 'Content-Type': MIME[extname(p)] || 'application/octet-stream' }); r.end(b); } catch { r.writeHead(404); r.end(); } }).listen(Number(opt.puerto) || 47631, '127.0.0.1');
await new Promise((ok, ko) => { srv.once('listening', ok); srv.once('error', ko); }); const port = srv.address().port;
let pw; try { pw = await import('playwright-core'); } catch { try { pw = await import('playwright'); } catch { console.error('Falta playwright-core: ejecuta «npm i playwright-core» en la carpeta de la app.'); process.exit(3); } }
await mkdir(profile, { recursive: true });
const ctx = await pw.chromium.launchPersistentContext(profile, { ...(opt.chrome ? { executablePath: opt.chrome } : { channel: 'chrome' }), headless: true, acceptDownloads: true, args: opt['sin-sandbox'] ? ['--no-sandbox'] : [] });
const save = () => writeFile(progFile, JSON.stringify({ done, at: new Date().toISOString() }));
let stop = false; process.on('SIGINT', () => { stop = true; console.log('\nInterrumpido: se guarda el progreso al terminar el lote actual…'); });
try {
  const page = ctx.pages()[0] || await ctx.newPage(); page.on('dialog', d => d.accept());
  await page.goto(`http://127.0.0.1:${port}/index.html`); await page.waitForFunction('window.__feedback&&window.__feedback.ready', null, { timeout: 90000 });
  const idle = () => page.evaluate(() => document.querySelector('#cancel')?.hidden !== false);
  const t0 = Date.now(); let nDone = 0, bDone = 0; const totalB = todo.reduce((n, f) => n + f.size, 0);
  for (const [i, b] of batches.entries()) {
    if (stop) break;
    await page.setInputFiles('#file', b.map(f => f.p));
    let quiet = 0; await new Promise(r => setTimeout(r, 1500));
    while (quiet < 3) { await new Promise(r => setTimeout(r, 1500)); quiet = (await idle()) ? quiet + 1 : 0; }
    for (const f of b) done[f.key] = 1; nDone += b.length; bDone += b.reduce((n, f) => n + f.size, 0); await save();
    const el = (Date.now() - t0) / 1000, eta = bDone ? el * (totalB - bDone) / bDone : 0;
    console.log(`Lote ${i + 1}/${batches.length} · ${nDone}/${todo.length} ficheros · ${gb(bDone)} de ${gb(totalB)} · ${Math.round(el / 60)} min · quedan ~${Math.round(eta / 60)} min`);
  }
  if (stop) { console.log('Progreso guardado. Vuelve a ejecutar el mismo comando para continuar.'); process.exit(0); }
  console.log('\nExportando…');
  await page.click('[data-go=datos]'); await page.fill('#enc-pass', String(opt.clave)); if (!opt.originales) await page.uncheck('#fbp-orig').catch(() => {}); else await page.check('#fbp-orig').catch(() => {});
  let dl; for (let t = 1; t <= 2 && !dl; t++) { try { [dl] = await Promise.all([page.waitForEvent('download', { timeout: 1800000 }), page.click('#fbp-export')]); await dl.saveAs(outFbp); } catch (e) { if (t === 2) throw e; dl = null; console.log('Reintentando la exportación…'); await new Promise(r => setTimeout(r, 3000)); } }
   const n = (await stat(outFbp)).size;
  console.log(`Listo: ${outFbp} (${(n / 1048576).toFixed(1)} MB). Impórtalo en la app: «Datos y copias» → Importar índice… y escribe la misma contraseña.`);
} catch (e) { await save(); console.error('\nSe interrumpió: ' + (e.message || e) + '\nEl progreso está guardado: vuelve a ejecutar el mismo comando para continuar.'); process.exitCode = 4; }
finally { await ctx.close().catch(() => {}); srv.close(); }
