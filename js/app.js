import { parseDoc, parseMail } from './parse.js';
import { DB } from './db.js';
import { sha256, processPdf, processImage, openPdfDoc } from './proc.js';
import { buildModel, renderHtml } from './report.js';
import { toDocx, toPdf, toXlsx, download, reportName } from './export.js';
import { Store } from './store.js';
import { Extras, encryptBytes, decryptBytes } from './extras.js';
import { packXlsx, askWhereToSave } from './export.js';
import * as Eq from './equipos.js';
import * as Dup from './duplicados.js';
import * as Cj from './cajetin.js';
import * as Mp from './mapa.js';
import { docTables } from './tablas.js';
import { openOcrReview } from './ocrreview.js';
import { initPanels, synVariants as synV0 } from './panels.js';
import { prepare as semPrepare, semVariants, explain as semExplain } from './semantic.js';
let SEM = false;
const synVariants = w => SEM ? [...new Set([...synV0(w), ...semVariants(w)])] : synV0(w);
import { openViewer } from './viewer.js';
import { compareDocs, hunks } from './compare.js';
import { parseValueQuery, matchValues, equiv } from './units.js';
import { CHK, chkLabel, chkDone, famKey, revOf, revGroups, buildMatrix } from './trace.js';
import { Lock } from './lock.js';
import { es } from './es.js';
import { initFlow } from './flow.js';
import { DOC_EXT, CAD_EXT, LEGACY_EXT, FORMAT_NAME } from './extract.js';

const $ = s => document.querySelector(s);
const esc = s => (s ?? '').toString().replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fdate = s => s ? s.replace('T', ' ').slice(0, 16) : '';
const PDF_EXT = ['pdf'], IMG_EXT = ['jpg', 'jpeg', 'png', 'tif', 'tiff'], MAIL_EXT = ['eml', 'msg'];
const ALL_EXT = [...PDF_EXT, ...IMG_EXT, ...MAIL_EXT, ...DOC_EXT];
const INLINE_MAX = 50 * 1024;   // imágenes pequeñas incrustadas (logos, firmas) no se indexan
const LOW_CONF = 60;
const extOf = n => (n.split('.').pop() || '').toLowerCase();

// ---- normalización (misma longitud: permite localizar posiciones en el texto original) ----
const normChar = c => { const d = c.normalize('NFD')[0].toLowerCase(); return d.length === 1 ? d : c.toLowerCase()[0]; };
const normLen = s => Array.from(s).map(normChar).join('');
const normTerm = t => t.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

let mini, cancel = false, busy = false;
const roots = new Map();   // rootId -> { id, name, handle }
const docsById = new Map();
let curProject = localStorage.getItem('fb-proj') || '';   // '' = todos los proyectos
const pj = d => d.project || 'General', inProj = d => !curProject || pj(d) === curProject;
const selected = new Set();   // documentos marcados para el informe
let lastResultIds = [], lastTerms = [];

const tokenize = t => t.split(/[^\p{L}\p{N}]+/u).filter(Boolean);   // separa por cualquier carácter que no sea letra o número (también tabuladores)
const miniOptions = () => ({
    fields: ['text'], storeFields: ['docId', 'pageNo'], idField: 'id',
    tokenize: tokenize, processTerm: t => normTerm(t) || null,
    searchOptions: { prefix: t => t.length > 2, combineWith: 'AND', tokenize: tokenize, processTerm: t => normTerm(t) || null },
  });
function newMini() {
  mini = new MiniSearch(miniOptions());
}
const pid = (d, p) => `${d}:${p}`;

async function loadIndex() {
  await Extras.load(); fillProjects();
  newMini(); docsById.clear();
  for (const d of await DB.all('docs')) { if (d.source === 'carpeta' && d.rootId == null) d.rootId = 1; docsById.set(d.id, d); }
  // Índice de búsqueda persistente: si nada ha cambiado desde que se guardó, se carga tal cual (sin releer ni descifrar todas las páginas)
  try {
    const st = await DB.get('meta', 'idxstate'), sv = st && !st.dirty ? await DB.get('meta', 'searchindex') : null;
    if (sv && sv.v === 1 && sv.n === await DB.count('pages')) { mini = MiniSearch.loadJSON(sv.json, miniOptions()); DB._dirty = false; return; }
  } catch { /* se reconstruye */ }
  const pages = await DB.all('pages');
  mini.addAll(pages.map(p => ({ id: pid(p.docId, p.pageNo), docId: p.docId, pageNo: p.pageNo, text: p.text })));
  saveMiniSoon();
}
let miniTimer = 0;
async function saveMini() {
  if (DB.readonly || !mini) return; clearTimeout(miniTimer);
  try { const n = await DB.count('pages'); await DB.put('meta', { v: 1, n, json: JSON.stringify(mini), at: new Date().toISOString() }, 'searchindex'); await DB.put('meta', { dirty: false }, 'idxstate'); DB._dirty = false; } catch { /* no es crítico */ }
}
const saveMiniSoon = () => { clearTimeout(miniTimer); miniTimer = setTimeout(saveMini, 4000); };
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden' && DB._dirty) saveMini(); });

// ---- proyectos, tema, usuario ----
function fillProjects() {
  const sel = $('#proj'); if (!sel) return;
  sel.innerHTML = `<option value="">Todos los proyectos</option>` + Extras.d.projects.map(p => `<option ${p === curProject ? 'selected' : ''}>${esc(p)}</option>`).join('');
  if (curProject && !Extras.d.projects.includes(curProject)) { curProject = ''; sel.value = ''; }
}
// ---- estado / mensajes ----
const setStatus = (t, cls = '') => { const e = $('#status'); e.className = 'msg ' + cls; e.textContent = t; e.hidden = !t; const b = $('#busy'); if (b) b.textContent = t ? '⏳ ' + t.slice(0, 80) : ''; };
const addMsg = (cls, html) => {
  if (cls === 'error') html = es(html);
  $('#upmsgs').insertAdjacentHTML('afterbegin', `<div class="msg ${cls}">${html}</div>`);
  if (!$('#toasts')) return;   // aviso flotante: se ve aunque estés en otra pestaña
  const t = document.createElement('div'); t.className = 'msg ' + cls; t.innerHTML = html; t.onclick = () => t.remove(); $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), cls === 'error' ? 14000 : 7000); while ($('#toasts').children.length > 4) $('#toasts').firstChild.remove();
};
// ---- pestañas (una pantalla de altura) ----
function goTab(name) {
  localStorage.setItem('fb-tab', name);
  document.querySelectorAll('[data-tab]').forEach(s => s.classList.toggle('on', s.dataset.tab === name));
  document.querySelectorAll('#tabs .tab').forEach(b => b.classList.toggle('on', b.dataset.go === name));
}
document.querySelectorAll('#tabs .tab').forEach(b => b.onclick = () => goTab(b.dataset.go));
goTab(localStorage.getItem('fb-tab') || 'inicio');

// ---- correos (.eml / .msg): se leen en js/mail.js (Web Worker) ----
const mailText = r => [`Asunto: ${r.subject}`, `De: ${r.from}`, `Para: ${r.to}`, r.cc ? `CC: ${r.cc}` : null, `Fecha: ${r.date ? r.date.replace('T', ' ').slice(0, 16) : ''}`, '', r.body].filter(x => x !== null).join('\n');

// ---- ingesta ----
const tick = () => new Promise(r => setTimeout(r));   // cede el control para que la página siga respondiendo
async function ingest({ file, buf, key, path, source, via, fileDate, parent, rootId, depth = 0, keep }) {
  const name = file.name, ext = extOf(name);
  if (!ALL_EXT.includes(ext)) { await DB.addLog('error', name, `Formato no admitido: .${ext}`); return { status: 'error', msg: `Formato no admitido: .${ext}` }; }
  if (!buf.byteLength) { await DB.addLog('error', name, 'Archivo vacío'); return { status: 'error', msg: 'Archivo vacío' }; }
  const sha = await sha256(buf);
  const dups = await DB.byIndex('docs', 'sha', sha);
  const dup = dups.find(d => d.key !== key && d.status === 'ok');
  const kind = PDF_EXT.includes(ext) ? 'pdf' : MAIL_EXT.includes(ext) ? 'correo' : CAD_EXT.includes(ext) ? 'plano' : DOC_EXT.includes(ext) ? 'documento' : 'imagen';
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const doc = {
    sha256: sha, key, name, path: path || null, storedName: `${stamp}_${kind}_${sha.slice(0, 8)}.${ext}`,
    kind, mime: file.type || '', source, via, size: buf.byteLength, fileDate, parentId: parent?.id ?? null, rootId: rootId ?? null,
    project: parent?.project ?? (rootId != null ? roots.get(rootId)?.project : null) ?? keep?.project ?? (curProject || 'General'),
    subject: parent?.subject ?? null, sender: parent?.sender ?? null, emailDate: parent?.emailDate ?? null, ingestedAt: new Date().toISOString(), pages: 0, status: 'ok',
    ...(keep ? { title: keep.title, tags: keep.tags, note: keep.note } : {}),
  };
  if (dup) {
    doc.status = 'duplicado'; doc.error = `Duplicado exacto de #${dup.id} (${dup.path ? dup.path.join('/') : dup.name})`;
    doc.id = await DB.put('docs', doc); docsById.set(doc.id, doc);
    await DB.addLog('duplicado', name, doc.error);
    return { status: 'duplicado', msg: doc.error, docId: dup.id };
  }
  doc.id = await DB.put('docs', doc);
  try {
    if (source !== 'carpeta') await DB.put('blobs', new Blob([buf], { type: file.type }), doc.id);
    const onP = t => setStatus(`${name}: ${t}`, 'info'), onS = t => setStatus(t, 'info');
    let pages, mailAtts = [];
    if (kind === 'correo') {
      const m = await parseMail(ext, buf);
      Object.assign(doc, { subject: keep?.subject || m.subject, sender: keep?.sender || m.from, to: keep?.to || m.to, emailDate: keep?.emailDate || m.date });
      pages = [{ pageNo: 1, method: 'correo', conf: null, text: mailText(m), steps: [{ step: 'extraccion_correo', detail: m.method }], processed: null }];
      mailAtts = m.atts;
    } else if (kind === 'documento' || kind === 'plano') {
      const note = { step: 'extraccion_texto', detail: `${FORMAT_NAME[ext] || ext}: texto extraído directamente, sin convertir a PDF` };
      setStatus(`${name}: leyendo ${FORMAT_NAME[ext] || ext}…`, 'info');
      const r = await parseDoc(ext, buf.slice(0));   // en un hilo aparte: la pantalla no se bloquea
      pages = r.pages.map(x => ({ pageNo: x.pageNo, label: x.label, method: kind === 'plano' ? 'plano' : 'documento', conf: null, text: x.text, steps: [note], processed: null }));
      if (kind === 'plano' && !cancel) {   // OCR del dibujo: texto trazado con líneas (no como entidad de texto) o presente solo en la imagen del plano
        try {
          setStatus(`${name}: dibujando el plano para OCR…`, 'info');
          const { cadScene, renderStrokes } = await import('./cadview.js'), { ocrClean, mergeDense } = await import('./proc.js'), sc = await cadScene(ext, new Uint8Array(buf.slice(0)));
          if (sc.strokes.length > 20) {
            const d = await ocrClean(renderStrokes(sc), t => setStatus(`${name}: OCR del dibujo… ${t || ''}`, 'info')), have = pages.map(x => x.text).join('\n'), m = mergeDense(have, d.text);
            if (m !== have) pages.push({ pageNo: pages.length + 1, label: 'OCR del dibujo', method: 'ocr', conf: Math.max(1, d.conf || 60), text: m.slice(have.length).replace(/^\s*\[[^\]]*\]\s*/, ''), steps: [{ step: 'ocr_dibujo', detail: 'plano dibujado a imagen y leído con OCR; solo se añaden palabras que no estaban en el texto extraído' }], processed: null });
          }
        } catch (e) { pages.forEach(x => x.steps = [...(x.steps || []), { step: 'ocr_dibujo', detail: 'no se pudo aplicar: ' + (e.message || e) }]); }
      }
      mailAtts = r.atts;   // ZIP: sus archivos · Word/Excel/PowerPoint: imágenes incrustadas (OCR automático)
    } else pages = kind === 'pdf' ? await processPdf(buf, onP, onS) : await processImage(file, buf, onP, onS);
    let low = 0; const mini_docs = [];
    for (const p of pages) {
      await tick();
      await DB.put('pages', { docId: doc.id, pageNo: p.pageNo, label: p.label || '', method: p.method, conf: p.conf, text: p.text, steps: p.steps });
      if (p.processed) await DB.put('pimg', p.processed, [doc.id, p.pageNo]);
      mini_docs.push({ id: pid(doc.id, p.pageNo), docId: doc.id, pageNo: p.pageNo, text: p.text });
      if (p.conf != null && p.conf < LOW_CONF) low++;
    }
    mini.addAll(mini_docs);
    doc.pages = pages.length; await DB.put('docs', doc); docsById.set(doc.id, doc);
    if (!parent) { const prevs = [...docsById.values()].filter(x => sameFamily(doc, x)); if (prevs.length) revHints.push({ id: doc.id, prev: prevs.sort((a, b) => b.id - a.id)[0].id }); }   // ¿otra revisión de un documento ya indexado?
    let msg = kind === 'correo' ? 'Correo indexado' : (kind === 'documento' || kind === 'plano') ? `Indexado (${FORMAT_NAME[ext] || ext}, ${pages.length} ${pages.length === 1 ? 'parte' : 'partes'})` : `Indexado (${pages.length} pág.)`;
    if (low) msg += ` — ${low} pág. con OCR de baja confianza`;
    if (kind === 'correo' || mailAtts.length) {
      doc.attachments = []; let nOk = 0, nSkip = 0, nInl = 0;
      for (const [i, a] of mailAtts.entries()) {
        const aext = extOf(a.name), entry = { name: a.name, size: a.bytes.byteLength, docId: null, note: '' };
        if (depth >= 3) { entry.note = 'anidamiento excesivo (máx. 3 niveles)'; nSkip++; }
        else if (!ALL_EXT.includes(aext)) {
          entry.note = LEGACY_EXT.includes(aext) ? `formato antiguo .${aext}: guárdalo como .${aext}x o PDF para indexarlo` : 'formato no indexable'; nSkip++;
          await DB.addLog('info', name, `Adjunto no indexado (${aext || 'sin extensión'}): ${a.name}`);
        }
        else if (a.inline && IMG_EXT.includes(aext) && a.bytes.byteLength < INLINE_MAX) { entry.note = 'imagen incrustada pequeña (firma/logo)'; nInl++; }
        else {
          const ab = a.bytes.buffer.slice(a.bytes.byteOffset, a.bytes.byteOffset + a.bytes.byteLength);
          const r = await ingest({ file: new File([ab], a.name, { type: a.mime }), buf: ab, key: `a:${doc.sha256}:${i}`, source: 'adjunto', via: `adjunto de #${doc.id}`, fileDate: doc.emailDate || doc.fileDate, parent: doc, depth: depth + 1 });
          entry.note = r.status === 'ok' ? 'indexado' : r.msg; entry.docId = r.docId ?? null; if (r.status === 'ok') nOk++;
        }
        doc.attachments.push(entry);
      }
      await DB.put('docs', doc); docsById.set(doc.id, doc);
      msg += ` — adjuntos: ${nOk} indexados` + (nSkip ? `, ${nSkip} de formato no indexable` : '') + (nInl ? `, ${nInl} imágenes incrustadas omitidas` : '');
    }
    await DB.addLog('info', name, msg);
    return { status: 'ok', msg, docId: doc.id };
  } catch (e) {
    doc.status = 'error'; doc.error = es(e.message || e); await DB.put('docs', doc); docsById.set(doc.id, doc);
    await DB.addLog('error', name, `Fallo de procesamiento: ${doc.error}`);
    return { status: 'error', msg: `Fallo de procesamiento: ${doc.error}` };
  }
}

async function removeDoc(id) {
  const nums = await DB.deleteDoc(id); docsById.delete(id);
  for (const n of nums) { try { mini.discard(pid(id, n)); } catch { /* ya no estaba en el índice (papelera) */ } }
}
// ---- editar / eliminar / reindexar ----
const children = id => [...docsById.values()].filter(c => c.parentId === id);
const descendants = id => children(id).flatMap(c => [c.id, ...descendants(c.id)]);
async function afterChange() {
  await refresh(); await runSearch(); await refreshReport();
  const dc = $('#detail').dataset.doc; if (dc && docsById.has(+dc) && !$('#detailcard').hidden) await showDoc(+dc, +$('#detail').dataset.page || 1, true); else if (dc) { $('#detailcard').hidden = true; $('#detail').dataset.doc = ''; }
}
const TRASH_DAYS = 30;
async function purgeNow(id) {   // eliminación definitiva; los archivos de carpeta dejan una «lápida» para que el reescaneo no los vuelva a indexar mientras no cambien
  const d = docsById.get(id); if (!d) return;
  for (const k of descendants(id)) await removeDoc(k);
  if (d.source === 'carpeta') {
    for (const p of await DB.purgeContent(id)) { try { mini.discard(pid(id, p)); } catch { /* ya fuera del índice */ } }
    if (Store.dir) await Store.removeDocFiles(id);
    Object.assign(d, { status: 'excluido', pages: 0, attachments: [], error: 'Excluido del índice por el usuario' });
    for (const k of ['title', 'tags', 'note', 'check', 'superseded', 'trashedAt', 'prevStatus', 'trashedWith']) delete d[k];
    await DB.put('docs', d);
  } else await removeDoc(id);
  selected.delete(id);
}
async function trashDocs(ids) {   // papelera: el contenido se conserva TRASH_DAYS días y se puede recuperar
  const now = new Date().toISOString();
  for (const id of ids) {
    const d = docsById.get(id); if (!d) continue;
    if (d.status !== 'ok') { await purgeNow(id); continue; }   // duplicados y errores no tienen contenido que recuperar
    const kids = descendants(id).map(k => docsById.get(k)).filter(Boolean);
    for (const t of [d, ...kids]) {
      if (t.status === 'papelera') continue;
      if (t.status === 'ok') for (const p of await DB.byIndex('pages', 'docId', t.id)) { try { mini.discard(pid(t.id, p.pageNo)); } catch { /* ya fuera */ } }
      t.prevStatus = t.status; t.status = 'papelera'; t.trashedAt = now; t.trashedWith = t === d ? null : id; await DB.put('docs', t); selected.delete(t.id);
    }
  }
}
async function untrash(id) {
  const d = docsById.get(id); if (!d || d.status !== 'papelera') return;
  for (const t of [d, ...[...docsById.values()].filter(x => x.trashedWith === id)]) {
    t.status = t.prevStatus || 'ok'; delete t.prevStatus; delete t.trashedAt; delete t.trashedWith; await DB.put('docs', t);
    if (t.status === 'ok') mini.addAll((await DB.byIndex('pages', 'docId', t.id)).map(p => ({ id: pid(t.id, p.pageNo), docId: t.id, pageNo: p.pageNo, text: p.text })));
  }
  await Extras.log('Recuperado de la papelera', d.name); await afterChange(); addMsg('ok', `<b>${esc(d.title || d.name)}</b> recuperado de la papelera.`);
}
async function autoPurge() {
  const lim = Date.now() - TRASH_DAYS * 864e5, old = [...docsById.values()].filter(d => d.status === 'papelera' && !d.trashedWith && Date.parse(d.trashedAt) < lim);
  for (const d of old) await purgeNow(d.id);
  if (old.length) await Extras.log('Papelera vaciada automáticamente', `${old.length} documento(s)`, `con más de ${TRASH_DAYS} días`);
}
function renderTrash() {
  const t = [...docsById.values()].filter(d => d.status === 'papelera' && !d.trashedWith && inProj(d)).sort((a, b) => b.trashedAt.localeCompare(a.trashedAt));
  $('#trash').innerHTML = t.length ? `<table><tr><th>Documento</th><th>Tipo</th><th>Eliminado</th><th>Se borra definitivamente</th><th></th></tr>${t.map(d => {
    const left = Math.max(0, Math.ceil((Date.parse(d.trashedAt) + TRASH_DAYS * 864e5 - Date.now()) / 864e5)), n = [...docsById.values()].filter(x => x.trashedWith === d.id).length;
    return `<tr><td>${esc(d.title || d.path?.join('/') || d.name)}${n ? ` <span class="m">+${n} adjunto(s)</span>` : ''}</td><td>${d.kind}</td><td>${fdate(d.trashedAt)}</td><td>en ${left} día(s)</td><td><a href="#" data-act="untrash" data-id="${d.id}">recuperar</a> · <a href="#" data-act="purge" data-id="${d.id}">eliminar ya</a></td></tr>`; }).join('')}</table>` : '<div class="empty">La papelera está vacía.</div>';
  $('#trash-empty').disabled = !t.length; $('#trash-n').textContent = t.length ? `(${t.length})` : '';
}
async function excludeDoc(id) {
  const d = docsById.get(id); if (!d) return;
  const n = descendants(id).length;
  if (!confirm(`¿Mover «${d.title || d.name}» a la papelera?${n ? `\n\nTambién sus ${n} adjunto(s) indexado(s).` : ''}\n\nDeja de aparecer en búsquedas e informes. Podrás recuperarlo durante ${TRASH_DAYS} días desde «Papelera» (pestaña Documentos). No se borra ningún archivo del disco.`)) return;
  await trashDocs([id]);
  await DB.addLog('info', d.name, 'Movido a la papelera por el usuario'); await Extras.log('Movido a la papelera', d.name, n ? `con ${n} adjunto(s)` : ''); await afterChange();
}
async function bulkDelete() {
  const ids = [...selected].filter(id => docsById.has(id)); if (!ids.length) return;
  if (!confirm(`¿Mover ${ids.length} documento(s) a la papelera (con sus adjuntos)?\nPodrás recuperarlos durante ${TRASH_DAYS} días. No se borra ningún archivo del disco.`)) return;
  await trashDocs(ids);
  await DB.addLog('info', 'varios', `${ids.length} documento(s) movidos a la papelera por el usuario`); await Extras.log('Movidos a la papelera', `${ids.length} documentos`); await afterChange();
}
async function restoreDoc(id) {   // lápidas antiguas (versiones anteriores): se vuelve a indexar desde la carpeta
  const d = docsById.get(id); if (!d || d.status !== 'excluido') return;
  await removeDoc(id); await Extras.log('Restaurado', d.name); await refresh(); await scan();
}
async function reindexDoc(id) {
  const d = docsById.get(id); if (!d) return;
  if (d.parentId) return addMsg('error', 'Un adjunto se reindexa desde el correo o documento que lo contiene.');
  if (busy) return addMsg('error', 'Hay un proceso en marcha; espera a que termine.');
  let f; try { f = await getFileOfDoc(d); } catch (e) { return addMsg('error', esc(e.message)); }
  if (!confirm(`¿Reindexar «${d.name}» desde el archivo original?\nSe descartan las correcciones manuales de texto; se conservan título, etiquetas, nota y puntos marcados.`)) return;
  busy = true;
  try {
    const marks = await DB.byIndex('marks', 'docId', id), keep = { project: d.project, title: d.title, tags: d.tags, note: d.note, subject: d.edited?.subject ? d.subject : null, sender: d.edited?.sender ? d.sender : null, to: d.edited?.to ? d.to : null, emailDate: d.edited?.emailDate ? d.emailDate : null };
    const buf = await f.arrayBuffer(), file = d.source === 'carpeta' ? f : new File([f], d.name, { type: f.type });
    const info = { file, buf, key: d.key, path: d.path, source: d.source, via: d.via, fileDate: d.fileDate, rootId: d.rootId, keep };
    for (const k of descendants(id)) await removeDoc(k);
    await removeDoc(id);
    const r = await ingest(info);
    if (r.status === 'ok') {
      const nd = docsById.get(r.docId); if (d.edited && nd) { nd.edited = d.edited; await DB.put('docs', nd); }
      for (const m of marks) { const { id: _o, ...rest } = m; await DB.put('marks', { ...rest, docId: r.docId }); }
      addMsg('ok', `<b>${esc(d.name)}</b> reindexado. ${esc(r.msg)}`); await Extras.log('Reindexado', d.name);
    } else addMsg(r.status, `<b>${esc(d.name)}</b> — ${esc(r.msg)}`);
  } catch (e) { addMsg('error', 'Error al reindexar: ' + esc(e.message)); }
  finally { busy = false; setStatus(''); await afterChange(); }
}
async function editMeta(id) {   // título, etiquetas, nota (y datos del correo) desde el formulario del detalle
  const d = docsById.get(id), g = k => ($('#ed-' + k)?.value ?? '').trim();
  d.title = g('title'); d.tags = g('tags'); d.note = g('note');
  if (g('project') && g('project') !== pj(d) && !d.parentId) { d.project = g('project'); for (const c of descendants(id)) { const cd = docsById.get(c); cd.project = d.project; await DB.put('docs', cd); } }
  for (const k of ['title', 'tags', 'note']) if (!d[k]) delete d[k];
  if (d.kind === 'correo') {
    d.edited = { ...(d.edited || {}) };
    for (const k of ['subject', 'sender', 'to']) if (g(k) !== (d[k] || '')) { d[k] = g(k); d.edited[k] = true; }
    if (g('emailDate') && g('emailDate') !== (d.emailDate || '').slice(0, 16)) { d.emailDate = g('emailDate'); d.edited.emailDate = true; }
    for (const c of descendants(id)) { const cd = docsById.get(c); Object.assign(cd, { subject: d.subject, sender: d.sender, emailDate: d.emailDate }); await DB.put('docs', cd); }
  }
  await DB.put('docs', d); await Extras.log('Datos editados', d.name, [d.title && 'título', d.tags && 'etiquetas', d.note && 'nota'].filter(Boolean).join(', ')); await afterChange(); addMsg('ok', 'Datos del documento actualizados.');
}
async function savePageText(id, pageNo) { await setPageText(id, pageNo, $('#ed-text').value); }
async function setPageText(id, pageNo, t) {
  const p = await DB.get('pages', [id, pageNo]);
  if (t === p.text) return;
  if (!p.origText) p.origText = p.text;
  p.text = t; p.edited = true; await DB.put('pages', p);
  try { mini.discard(pid(id, pageNo)); } catch { /* no estaba */ }
  mini.add({ id: pid(id, pageNo), docId: id, pageNo, text: t });
  await DB.addLog('info', docsById.get(id).name, `Texto de la parte ${pageNo} corregido manualmente`); await Extras.log('Texto corregido', docsById.get(id).name, `parte ${pageNo}`); await afterChange();
}
async function restorePageText(id, pageNo) {
  const p = await DB.get('pages', [id, pageNo]); if (!p?.origText) return;
  if (!confirm('¿Volver al texto extraído originalmente? Se perderá tu corrección.')) return;
  p.text = p.origText; delete p.origText; delete p.edited; await DB.put('pages', p);
  try { mini.discard(pid(id, pageNo)); } catch { /* */ }
  mini.add({ id: pid(id, pageNo), docId: id, pageNo, text: p.text }); await afterChange();
}

// Barra de progreso común (importación y reescaneo)
const prog = { start(total) { $('#prog').hidden = false; $('#progbar').max = Math.max(1, total); $('#progbar').value = 0; $('#progtxt').textContent = `0 / ${total}`; this.total = total; },
  step(i, name) { $('#progbar').value = i; $('#progtxt').textContent = `${i} / ${this.total} · ${name}`.slice(0, 140); }, end() { $('#prog').hidden = true; } };
async function importFiles(files, via) {
  if (DB.readonly) return addMsg('error', 'Modo solo lectura activo: no se pueden importar archivos.');   // files: File o { file, rel: ['sub','carpeta','archivo.pdf'] }
  if (busy) return addMsg('error', 'Hay un proceso en marcha; espera a que termine.');
  files = files.map(f => f instanceof File ? { file: f, rel: null } : f).filter(x => x.file);
  if (!files.length) return;
  busy = true; cancel = false; $('#cancel').hidden = false; prog.start(files.length); let i = 0, n = { ok: 0, dup: 0, err: 0 };
  try {
    for (const { file: f, rel } of files) {
      if (cancel) break;
      prog.step(i++, rel ? rel.join('/') : f.name);
      const buf = await f.arrayBuffer(), shown = rel ? rel.join('/') : f.name;
      const r = await ingest({ file: f, buf, key: 'i:' + shown + ':' + f.size + ':' + f.lastModified, path: rel, source: 'importado', via, fileDate: new Date(f.lastModified).toISOString() });
      if (r.status === 'ok') n.ok++; else if (r.status === 'duplicado') n.dup++; else n.err++;
      if (files.length <= 12 || r.status !== 'ok') addMsg(r.status, `<b>${esc(shown)}</b> — ${esc(r.msg)}`);
      await Extras.log('Importado (' + via + ')', shown, r.status);
    }
    if (files.length > 12) addMsg(cancel ? 'duplicado' : 'ok', `${cancel ? 'Interrumpido. ' : ''}Importación terminada: ${n.ok} indexados · ${n.dup} duplicados · ${n.err} con error (de ${files.length}).`);
  } finally { busy = false; $('#cancel').hidden = true; prog.end(); setStatus(''); await refresh(); await runSearch(); flushRevHints(); }
}
// Carpeta soltada con el ratón: se recorre entera (subcarpetas incluidas) y se importan los formatos admitidos
const readAll = r => new Promise((res, rej) => { const out = []; const go = () => r.readEntries(es => es.length ? (out.push(...es), go()) : res(out), rej); go(); });
async function walkEntry(en, path, out) {
  if (en.name.startsWith('.') || en.name === '$RECYCLE.BIN' || /^(Thumbs\.db|desktop\.ini)$/i.test(en.name)) return;
  if (en.isFile) { if (ALL_EXT.includes(extOf(en.name))) out.push({ file: await new Promise((res, rej) => en.file(res, rej)), rel: [...path, en.name] }); }
  else if (en.isDirectory) for (const c of await readAll(en.createReader())) await walkEntry(c, [...path, en.name], out);
}
async function importDropped(entries) {
  setStatus('Leyendo la carpeta…', 'info'); const out = [];
  try { for (const en of entries) await walkEntry(en, [], out); } finally { setStatus(''); }
  if (!out.length) return addMsg('duplicado', 'La carpeta no contiene archivos de formatos admitidos.');
  return importFiles(out, 'arrastrar carpeta');
}

// ---- carpeta ----
const SYS_DIRS = /^(\$.*|system volume information|windows|windows\.old|program files|program files \(x86\)|programdata|appdata|recovery|msocache|perflogs|found\.\d+|node_modules)$/i;
async function* walk(dir, path = []) {
  for await (const [name, h] of dir.entries()) {
    if (name.startsWith('.') || /^(Thumbs\.db|desktop\.ini)$/i.test(name) || (h.kind === 'directory' && SYS_DIRS.test(name) && path.length < 2)) continue;
    if (h.kind === 'directory') yield* walk(h, [...path, name]);
    else if (ALL_EXT.includes(extOf(name))) yield { handle: h, path: [...path, name] };
  }
}
async function ensurePerm(handle) {
  if (!handle.queryPermission) return true;
  if ((await handle.queryPermission({ mode: 'read' })) === 'granted') return true;
  return (await handle.requestPermission({ mode: 'read' })) === 'granted';
}
async function saveRoots() {
  await DB.put('meta', [...roots.values()].map(r => ({ id: r.id, name: r.name, handle: r.handle, project: r.project })), 'folders');
}
function renderRoots() {
  $('#folders').innerHTML = roots.size ? [...roots.values()].map(r =>
    `<span class="tag${r.handle ? '' : ' warn'}" style="font-size:13px;padding:3px 9px">📁 ${esc(r.name)} <span class="m">[${esc(r.project || 'General')}]</span>${r.handle ? '' : ' (volver a elegir)'} <a href="#" data-rmroot="${r.id}" title="Quitar carpeta y sus documentos del índice">✕</a></span>`).join(' ')
    : '<span class="m">ninguna (elige una carpeta de documentos y/o una de correos)</span>';
  $('#scan').disabled = !roots.size;
}
async function addRoot(h, remember = true) {
  for (const r of roots.values()) if (r.handle && await r.handle.isSameEntry(h)) return r;   // ya añadida
  for (const r of roots.values()) if (!r.handle && r.name === h.name) { r.handle = h; renderRoots(); if (remember) await saveRoots(); return r; }   // carpeta restaurada desde la copia en disco
  const id = (Math.max(0, ...roots.keys()) || 0) + 1, r = { id, name: h.name, handle: h, project: curProject || 'General' };
  roots.set(id, r); renderRoots(); if (remember) await saveRoots(); return r;
}
async function removeRoot(id) {
  const r = roots.get(id); if (!r) return;
  if (!confirm(`Se quitará la carpeta «${r.name}» y sus documentos y correos del índice. No se toca ningún archivo del disco. ¿Continuar?`)) return;
  for (const d of [...docsById.values()]) if (d.rootId === id || (d.parentId && docsById.get(d.parentId)?.rootId === id)) await removeDoc(d.id);
  roots.delete(id); renderRoots(); await saveRoots(); await refresh(); await runSearch();
}
async function pickFolder() {
  if (!window.showDirectoryPicker) return addMsg('error', 'Este navegador no permite elegir carpetas. Usa Edge o Chrome (o arrastra/pega/selecciona archivos).');
  try { const h = await window.showDirectoryPicker({ id: 'feedback-docs', mode: 'read' }); await addRoot(h); await scan(); }
  catch (e) { if (e.name !== 'AbortError') addMsg('error', pickerErr(e)); }
}
const pickerErr = e => /system files|SecurityError/i.test(e.name + ' ' + e.message)
  ? 'Chrome/Edge no deja elegir esa ubicación (raíz de una unidad, carpeta del sistema o ruta de red). <b>Alternativas:</b> arrastra la unidad o las carpetas a la tarjeta «Analizar una unidad completa» (pestaña Documentos), elige una subcarpeta, o usa el indexado por lotes con el comando que ahí se genera.'
  : esc(e.message);
async function scan(quiet = false) {
  if (DB.readonly) return quiet ? undefined : addMsg('error', 'Modo solo lectura activo: no se puede escanear.');   // quiet: pasada automática, sin mensajes si no hay novedades ni peticiones de permiso
  if (!roots.size) return;
  if (busy) return quiet ? undefined : addMsg('error', 'Hay un proceso en marcha; espera a que termine.');
  const ok = [];
  for (const r of roots.values()) {
    if (!r.handle) { if (!quiet) addMsg('duplicado', `La carpeta «${esc(r.name)}» no está enlazada en este equipo: vuelve a elegirla con «Añadir carpeta…».`); continue; }
    const granted = quiet ? (await r.handle.queryPermission({ mode: 'read' })) === 'granted' : await ensurePerm(r.handle);
    if (granted) ok.push(r); else if (!quiet) addMsg('error', `Sin permiso de lectura sobre «${esc(r.name)}».`);
  }
  $('#autohint').textContent = quiet && ok.length < roots.size ? '⏸ Reescaneo en pausa: pulsa «Buscar nuevos o modificados» para reconceder permiso a las carpetas.' : '';
  if (!ok.length) return;
  busy = true; cancel = false; $('#cancel').hidden = false;
  let n = { ok: 0, dup: 0, err: 0, skip: 0, mod: 0 }, changed = false;
  try {
    for (const r of ok) {
      if (!quiet) setStatus(`Buscando archivos en «${r.name}»…`, 'info');
      const found = []; for await (const e of walk(r.handle)) found.push(e);
      let i = 0, shown = false;
      for (const e of found) {
        if (cancel) break; i++; await tick();
        const key = `c:${r.id}:${e.path.join('/')}`;
        const file = await e.handle.getFile();
        const fileDate = new Date(file.lastModified).toISOString();
        const prev = (await DB.byIndex('docs', 'key', key))[0];
        if (prev && prev.size === file.size && prev.fileDate === fileDate && prev.status !== 'error') { n.skip++; continue; }
        if (prev) { await removeDoc(prev.id); n.mod++; await DB.addLog('info', file.name, 'Archivo modificado en la carpeta: se reindexa'); }
        if (!shown) { prog.start(found.length); shown = true; } prog.step(i, e.path.join('/'));
        setStatus(`«${r.name}» (${i}/${found.length}) ${e.path.join('/')}`, 'info');
        const buf = await file.arrayBuffer();
        const res = await ingest({ file, buf, key, path: e.path, source: 'carpeta', via: 'carpeta', fileDate, rootId: r.id });
        if (res.status === 'ok') n.ok++; else if (res.status === 'duplicado') n.dup++; else n.err++;
        if (res.status !== 'ok') addMsg(res.status, `<b>${esc(r.name + '/' + e.path.join('/'))}</b> — ${esc(res.msg)}`);
      }
      if (cancel) break;
    }
    changed = n.ok + n.mod + n.dup + n.err > 0;
    if (!quiet || changed) addMsg(cancel ? 'duplicado' : 'ok', `${quiet ? 'Reescaneo automático. ' : ''}${cancel ? 'Interrumpido. ' : 'Carpetas procesadas. '}Nuevos: ${n.ok} · ya indexados: ${n.skip} · modificados: ${n.mod} · duplicados: ${n.dup} · errores: ${n.err}`);
  } catch (e) { addMsg('error', 'Error al leer la carpeta: ' + esc(e.message)); }
  finally { busy = false; $('#cancel').hidden = true; prog.end(); setStatus(''); if (!quiet || changed) { await refresh(); await runSearch(); } flushRevHints(); }
}

// ---- abrir originales ----
async function getFileOfDoc(d) {
  if (d.source !== 'carpeta') {
    const b = await DB.get('blobs', d.id);
    if (!b) throw new Error('El original no está en este navegador (índice importado sin archivos).');
    return b;
  }
  const r = roots.get(d.rootId);
  if (!r || !r.handle) throw new Error('La carpeta de este documento no está enlazada: vuelve a elegirla con «Añadir carpeta…».');
  if (!(await ensurePerm(r.handle))) throw new Error('Sin permiso sobre la carpeta (pulsa de nuevo y acepta).');
  let h = r.handle;
  for (const seg of d.path.slice(0, -1)) h = await h.getDirectoryHandle(seg);
  return (await (await h.getFileHandle(d.path.at(-1))).getFile());
}
async function openOriginal(id, page) {
  try {
    const d = docsById.get(id), f = await getFileOfDoc(d), ext = extOf(d.name), nm = d.title || d.name;
    if (d.kind === 'plano' && ['dwg', 'dxf', 'dgn'].includes(ext)) { const { openCadViewer } = await import('./cadview.js'); return openCadViewer({ blob: f, name: nm, ext, terms: lastTerms }); }
    if (d.kind === 'pdf') return openViewer({ blob: new Blob([f], { type: 'application/pdf' }), name: nm, pageNo: page || 1, terms: lastTerms, docId: d.id });
    const { openPreview } = await import('./preview.js');
    const pages = (await DB.byIndex('pages', 'docId', d.id)).sort((a, b) => a.pageNo - b.pageNo);
    return openPreview({ blob: f, name: nm, file: d.name, ext, kind: d.kind, pages, pageNo: page || 1, terms: lastTerms, docId: d.id, fmt: p => d.kind === 'correo' ? mailBody(p.text) : p.text });
  } catch (e) { addMsg('error', esc(e.message)); }
}
async function openProcessed(id, page) {
  const b = await DB.get('pimg', [id, page]); if (!b) return;
  window.open(URL.createObjectURL(b), '_blank');
}

// ---- búsqueda ----
function parseQuery(q) {
  const words = [], phrases = [];
  for (const m of q.matchAll(/"([^"]+)"|(\S+)/g)) { if (m[1]) { phrases.push(m[1]); words.push(m[1]); } else words.push(m[2]); }
  return { words, phrases };
}
function snippet(text, terms) {
  const n = normLen(text); let first = -1; const spans = [];
  for (const t of terms) { const nt = normTerm(t); if (!nt) continue; let i = -1, k = 0; while ((i = n.indexOf(nt, i + 1)) >= 0 && k++ < 20) { spans.push([i, i + nt.length]); if (first < 0 || i < first) first = i; } }
  const start = Math.max(0, (first < 0 ? 0 : first) - 70), end = Math.min(text.length, start + 240);
  let out = '', pos = start;
  for (const [a, b] of spans.filter(s => s[0] >= start && s[1] <= end).sort((x, y) => x[0] - y[0])) { if (a < pos) continue; out += esc(text.slice(pos, a)) + '<mark>' + esc(text.slice(a, b)) + '</mark>'; pos = b; }
  out += esc(text.slice(pos, end));
  return (start > 0 ? '… ' : '') + out.replace(/\n/g, ' ') + (end < text.length ? ' …' : '');
}
const readSpec = () => ({ q: $('#q').value.trim(), kind: $('#kind').value, ftype: $('#ftype').value, desde: $('#desde').value, hasta: $('#hasta').value, asunto: $('#asunto').value.trim(), remitente: $('#remitente').value.trim(), etiqueta: $('#etiqueta').value.trim(), fz: $('#fz').checked, sem: $('#sem').checked, sust: $('#sust').checked });
const writeSpec = sp => { $('#q').value = sp.q || ''; $('#kind').value = sp.kind || ''; $('#ftype').value = sp.ftype || ''; $('#desde').value = sp.desde || ''; $('#hasta').value = sp.hasta || ''; $('#asunto').value = sp.asunto || ''; $('#remitente').value = sp.remitente || ''; $('#etiqueta').value = sp.etiqueta || ''; $('#fz').checked = !!sp.fz; $('#sem').checked = !!sp.sem; $('#sust').checked = !!sp.sust; };
const docDay = d => (d.emailDate || d.fileDate).slice(0, 10);
const docFilter = sp => {
  const ft = sp.ftype || '', kind = sp.kind || '', desde = sp.desde || '', hasta = sp.hasta || '', asu = normTerm(sp.asunto || ''), rem = normTerm(sp.remitente || ''), tag = normTerm(sp.etiqueta || '');
  return d => d && d.status === 'ok' && inProj(d) && (!sp.sust || !d.superseded) && (!kind || d.kind === kind) && (!ft || (ft === 'img' ? d.kind === 'imagen' : extOf(d.name) === ft)) && (!desde || docDay(d) >= desde) && (!hasta || docDay(d) <= hasta)
    && (!asu || normTerm(d.subject || '').includes(asu)) && (!rem || normTerm(d.sender || '').includes(rem)) && (!tag || normTerm((d.tags || '') + ' ' + (d.title || '')).includes(tag));
};
const words0 = q => parseQuery(q || '').words;
const FUZZY = t => t.length > 4 ? 0.2 : false;   // erratas de OCR: hasta ~20 % de letras distintas en palabras de más de 4 letras
async function runSearch(spec, render = true) {   // render=false: solo devuelve los ids de documento (búsquedas guardadas)
  const sp = spec || readSpec(), okDoc = docFilter(sp), CAP = render ? 100 : 500;
  let rows = [], terms = [], hdr = '';
  SEM = !!sp.sem; if (SEM) await semPrepare();
  const vq = sp.q ? parseValueQuery(sp.q) : null, q = vq ? vq.rest : sp.q;   // «caudal > 5000 m3/h»: valor con unidad normalizada
  if (q || vq) {
    const { words, phrases } = parseQuery(q || '');
    terms = words.flatMap(w => synVariants(w)).flatMap(w => w.split(/[\s\p{P}]+/u));
    let cand;   // páginas candidatas: [docId, pageNo, score, matchedTerms]
    if (words.length) {
      const hits = mini.search({ combineWith: 'AND', queries: words.map(w => ({ combineWith: 'OR', queries: synVariants(w) })) }, sp.fz ? { fuzzy: FUZZY } : {}).filter(h => okDoc(docsById.get(h.docId)));
      cand = hits.map(h => [h.docId, h.pageNo, h.score, h.terms]);
    } else {   // solo valor: se recorren las páginas de los documentos que pasan los filtros
      cand = []; for (const d of [...docsById.values()].filter(okDoc).sort((a, b) => b.id - a.id)) for (const pg of (await DB.byIndex('pages', 'docId', d.id)).sort((x, y) => x.pageNo - y.pageNo)) cand.push([d.id, pg.pageNo, 0, []]);
    }
    for (const [docId, pageNo, score, mt] of cand) {
      if (rows.length >= CAP) break;
      const p = await DB.get('pages', [docId, pageNo]); if (!p) continue;
      if (phrases.length && !phrases.every(ph => normLen(p.text).replace(/\s+/g, ' ').includes(normLen(ph).replace(/\s+/g, ' ')))) continue;
      let vm = null; if (vq) { vm = matchValues(p.text, vq.cond); if (!vm.length) continue; }
      const tt = [...terms, ...(sp.fz ? (mt || []) : []), ...(vm || []).map(v => v.raw)];
      rows.push({ d: docsById.get(docId), p, score, snip: render ? snippet(p.text, tt) + (vm ? ` <span class="m">⟶ ${vm.slice(0, 4).map(v => esc(v.raw) + (equiv(v) ? ' (' + esc(equiv(v)) + ')' : '')).join(' · ')}</span>` : '') : '' });
    }
    if (render && SEM && words0(q).length) hdr += 'Por significado: ' + words0(q).map(semExplain).filter(Boolean).join(' · ') + ' · ';
    if (render && vq) hdr = `Valor buscado: ${vq.cond.label} (${vq.cond.dim}; unidades equivalentes incluidas) · `;
  } else {
    for (const d of [...docsById.values()].filter(okDoc).sort((a, b) => b.id - a.id).slice(0, render ? 30 : CAP)) {
      const p = await DB.get('pages', [d.id, 1]); rows.push({ d, p, score: 0, snip: render ? esc((p?.text || '').slice(0, 160)) : '' });
    }
  }
  if (!render) return [...new Set(rows.map(r => r.d.id))];
  lastTerms = terms;
  return showRows(rows, hdr);
}
// Páginas parecidas a una dada: sus palabras más características (sin las muy comunes) buscadas como «cualquiera de ellas»
const STOP = new Set('de la que el en y a los se del las un por con no una su para es al lo como mas pero sus le ya o este si porque esta entre cuando muy sin sobre tambien me hasta hay donde quien desde todo nos durante todos uno les ni contra otros ese eso ante ellos e esto antes algunos unos yo otro otras otra tanto esa estos mucho quienes nada muchos cual poco ella estar estas algunas algo mi mis te ti tu tus ellas os esos esas sera seran segun tipo deberan debera debe deben cada pagina the and of to in is for on with that this are be as by or at from'.split(' '));
function topTerms(text, k = 14) {
  const f = new Map(); for (const w of tokenize(text)) { const t = normTerm(w); if (t.length < 4 || STOP.has(t) || /^\d+$/.test(t)) continue; f.set(t, (f.get(t) || 0) + 1); }
  return [...f].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length).slice(0, k).map(x => x[0]);
}
async function similarTo(docId, pageNo) {
  const p = await DB.get('pages', [docId, pageNo]); if (!p) return;
  const terms = topTerms(p.text); if (terms.length < 3) return addMsg('duplicado', 'Esta página tiene muy poco texto para buscar otras parecidas.');
  const okDoc = docFilter({}), hits = mini.search({ combineWith: 'OR', queries: terms }, { prefix: false, fuzzy: false }).filter(h => h.docId !== docId && okDoc(docsById.get(h.docId))).slice(0, 40), rows = [];
  for (const h of hits) { const q = await DB.get('pages', [h.docId, h.pageNo]); if (q) rows.push({ d: docsById.get(h.docId), p: q, score: h.score, snip: snippet(q.text, terms) }); }
  lastTerms = terms; goTab('buscar');
  const d = docsById.get(docId); await showRows(rows, `Parecidas a «${d.title || d.name}» (${p.label || 'pág. ' + p.pageNo}) por sus palabras más características · `, true);
}
async function showRows(rows, hdr = '', keepSort = false) {
  const sort = keepSort ? 'rel' : $('#sort').value, when = r => r.d.emailDate || r.d.fileDate || '';
  if (sort === 'fecha-desc') rows.sort((a, b) => when(b).localeCompare(when(a))); else if (sort === 'fecha-asc') rows.sort((a, b) => when(a).localeCompare(when(b)));
  const total = rows.length, extra = new Map();
  if ($('#grp').checked) { const seen = new Map(); rows = rows.filter(r => { if (seen.has(r.d.id)) { extra.set(r.d.id, (extra.get(r.d.id) || 0) + 1); return false; } seen.set(r.d.id, 1); return true; }); }
  lastResultIds = [...new Set(rows.map(r => r.d.id))];
  const kc = {}; rows.forEach(r => kc[r.d.kind] = (kc[r.d.kind] || 0) + 1);
  $('#rescount').textContent = rows.length ? hdr + `${total} coincidencia(s) en ${new Set(rows.map(r => r.d.id)).size} documento(s) · ` + Object.entries(kc).map(([k, n]) => `${n} ${k}`).join(' · ') : '';
  $('#results').innerHTML = rows.length ? rows.map(({ d, p, snip }) => {
    const where = d.path ? [roots.get(d.rootId)?.name, ...d.path].filter(Boolean).join(' / ') : d.name, low = p.conf != null && p.conf < LOW_CONF, mail = d.kind === 'correo';
    const par = d.parentId ? docsById.get(d.parentId) : null;
    return `<div class="res"><div class="t"><a href="#" data-open="${d.id}" data-page="${p.pageNo}" title="Abrir el original con el texto resaltado">${esc(d.title || (mail ? (d.subject || d.name) : d.name))}</a> <span class="m">· ${mail ? 'correo' : (p.label || 'pág. ' + p.pageNo)}${extra.get(d.id) ? ` · +${extra.get(d.id)} coincidencia(s) más` : ''}</span> <span class="tag">${esc(pj(d))}</span> <span class="racts"><a href="#" data-open="${d.id}" data-page="${mail ? 1 : p.pageNo}" title="Abre el original a pantalla completa con la búsqueda resaltada">abrir original (${esc(d.name.split('.').pop())})</a> · <a href="#" data-detail="${d.id}" data-page="${p.pageNo}">ver / editar</a> · <a href="#" data-similar="${d.id}" data-page="${p.pageNo}" title="Otras páginas con palabras características parecidas">más como este</a> · <a href="#" data-act="exclude" data-id="${d.id}">eliminar</a></span></div>
      ${(mail || par) ? `<div class="m">${mail ? '' : 'Adjunto del correo «' + esc(par?.subject || '') + '» · '}De: ${esc(d.sender || '')}${mail ? ' · Para: ' + esc(d.to || '') : ''} · ${fdate(d.emailDate)}</div>` : ''}
      <div class="s">${snip}</div>
      <div class="m"><span class="tag">${d.kind}</span><span class="tag">${p.method === 'ocr' ? 'OCR ' + Math.round(p.conf) + '%' : p.method === 'correo' ? 'cuerpo del correo' : p.method === 'plano' ? 'texto del plano' : p.method === 'documento' ? 'texto del documento' : 'texto nativo'}</span>
      ${low ? '<span class="tag warn">⚠ OCR de baja confianza: verificar contra el original</span>' : ''}
      ${esc(where)}${mail ? '' : ' · archivo de ' + fdate(d.fileDate)} ${p.edited ? ' <span class="tag warn">texto corregido</span>' : ''}${d.tags ? ' ' + d.tags.split(',').map(t => '<span class="tag">' + esc(t.trim()) + '</span>').join('') : ''}
      ${d.kind === 'imagen' ? ` · <a href="#" data-proc="${d.id}" data-page="${p.pageNo}">versión procesada</a>` : ''}</div></div>`;
  }).join('') : '<div class="empty">Sin resultados.</div>';
  return lastResultIds;
}


// ---- vista previa de correo con sus adjuntos y su hilo ----
const mailBody = t => { const i = t.indexOf('\n\n'); return i >= 0 ? t.slice(i + 2) : t; };
const subjKey = s => normTerm((s || '(sin asunto)').replace(/^\s*((re|rv|fw|fwd|enc|r)\s*:\s*)+/i, '')).trim();
const ICON = { pdf: '📕', doc: '📘', docx: '📘', docm: '📘', xlsm: '📗', pptm: '📙', xls: '📗', xlsx: '📗', ppt: '📙', pptx: '📙', dwg: '📐', dxf: '📐', dgn: '📐', zip: '🗜', png: '🖼', jpg: '🖼', jpeg: '🖼', tif: '🖼', tiff: '🖼', eml: '✉', msg: '✉' };
function mailHtml(d) {
  const thread = [...docsById.values()].filter(x => x.kind === 'correo' && x.status === 'ok' && inProj(x) && subjKey(x.subject) === subjKey(d.subject)).sort((a, b) => (a.emailDate || '').localeCompare(b.emailDate || '') || a.id - b.id);
  const i = thread.findIndex(x => x.id === d.id), att = x => x.attachments || [];
  const chip = (a, from) => `<span class="chip">${ICON[extOf(a.name)] || '📄'} ${a.docId ? `<a href="#" data-detail="${a.docId}" data-page="1">${esc(a.name)}</a>` : esc(a.name)} <span class="m">${Math.max(1, Math.round(a.size / 1024))} KB${a.note && a.note !== 'indexado' ? ' · ' + esc(a.note) : ''}${from ? ' · ' + esc(from) : ''}</span></span>`;
  const tAtt = thread.flatMap(x => att(x).filter(a => a.docId).map(a => chip(a, x.id === d.id ? '' : fdate(x.emailDate).slice(0, 10))));
  return `<div class="mailprev"><div class="mh"><b>${esc(d.subject || '(sin asunto)')}</b><table class="mt"><tr><td>De</td><td>${esc(d.sender || '')}</td></tr><tr><td>Para</td><td>${esc(d.to || '')}</td></tr><tr><td>Fecha</td><td>${fdate(d.emailDate)}</td></tr></table></div>
    <div class="m" style="margin:6px 0">📎 Adjuntos (${att(d).length}): ${att(d).length ? att(d).map(a => chip(a)).join(' ') : 'ninguno'} · <a href="#" data-open="${d.id}" data-page="1">abrir correo original</a></div>
    ${thread.length > 1 ? `<div class="m">🧵 Hilo de ${thread.length} correos: ${i > 0 ? `<a href="#" data-detail="${thread[i - 1].id}" data-page="1">◀ anterior</a> · ` : ''}${thread.map((x, k) => k === i ? `<b>${k + 1}</b>` : `<a href="#" data-detail="${x.id}" data-page="1" title="${esc((x.sender || '') + ' · ' + fdate(x.emailDate))}">${k + 1}</a>`).join(' · ')}${i < thread.length - 1 ? ` · <a href="#" data-detail="${thread[i + 1].id}" data-page="1">siguiente ▶</a>` : ''}</div>
      <div class="m" style="margin-top:4px">Adjuntos de todo el hilo: ${tAtt.length ? tAtt.join(' ') : 'ninguno'}</div>` : ''}</div>`;
}

const chkHtml = d => `<div id="chkbox"><details style="margin-top:8px" ${d.check || d.superseded ? 'open' : ''}><summary><b>☑ Lista de comprobación</b> <span class="m">${esc(chkLabel(d)) || 'sin marcar'}</span></summary>
  <div style="display:flex;flex-direction:column;gap:3px;margin:6px 0">${CHK.map(([k, l]) => `<label><input type="checkbox" data-chk="${k}" data-doc="${d.id}" ${d.check?.[k] ? 'checked' : ''}> ${l}${d.check?.[k] ? ` <span class="m">— ${esc(d.check[k].by)} · ${fdate(d.check[k].at)}</span>` : ''}</label>`).join('')}</div>
  ${d.superseded ? `<div class="m"><span class="tag warn">sustituido</span> por ${docsById.get(d.superseded.by) ? `<a href="#" data-detail="${d.superseded.by}" data-page="1">${esc(docsById.get(d.superseded.by).name)}</a>` : 'otra revisión'} (${esc(d.superseded.user)} · ${fdate(d.superseded.at)}) · <a href="#" data-unsup="${d.id}">quitar marca</a></div>` : ''}</details></div>`;
document.addEventListener('change', async e => {
  const c = e.target.closest('[data-chk]'); if (!c) return;
  const d = docsById.get(+c.dataset.doc); if (!d) return; d.check = { ...(d.check || {}) };
  if (c.checked) d.check[c.dataset.chk] = { by: Extras.user(), at: new Date().toISOString() }; else delete d.check[c.dataset.chk];
  if (!Object.keys(d.check).length) delete d.check;
  await DB.put('docs', d); await Extras.log('Lista de comprobación', d.name, `${CHK.find(x => x[0] === c.dataset.chk)[1]}: ${c.checked ? 'marcado' : 'desmarcado'}`);
  const box = $('#chkbox'); if (box) box.outerHTML = chkHtml(d); await refresh();
});

async function showDoc(id, page, stay = false) {
  const d = docsById.get(id), pages = (await DB.byIndex('pages', 'docId', id)).sort((a, b) => a.pageNo - b.pageNo);
  const pg = pages.find(p => p.pageNo === page) || pages[0]; if (!pg) return;
  $('#detailcard').hidden = false; $('#detail').dataset.doc = id; $('#detail').dataset.page = pg.pageNo;
  $('#detail').innerHTML = `<div><b>${esc(d.title || d.name)}</b>${d.title ? ` <span class="m">(${esc(d.name)})</span>` : ''}${d.tags ? ' ' + d.tags.split(',').map(t => `<span class="tag">${esc(t.trim())}</span>`).join('') : ''} <span class="m">→ nombre asignado ${esc(d.storedName)} · SHA-256 ${esc(d.sha256.slice(0, 16))}…</span></div>
    ${d.kind === 'correo' ? mailHtml(d) : ''}
    ${d.parentId && docsById.get(d.parentId) ? `<div class="m">Adjunto del correo <a href="#" data-detail="${d.parentId}" data-page="1">«${esc(docsById.get(d.parentId).subject)}»</a> · <a href="#" data-open="${d.id}" data-page="1">abrir adjunto</a></div>` : ''}
    <div class="m">${d.kind === 'correo' ? 'Correo' : (pg.label ? pg.label[0].toUpperCase() + pg.label.slice(1) : 'Página ' + pg.pageNo) + ' · parte ' + pg.pageNo + ' de ' + d.pages} · ${pg.method === 'correo' ? 'texto extraído del correo' : pg.method === 'plano' ? 'texto extraído del plano' : pg.method === 'documento' ? 'texto extraído del documento' : pg.method === 'ocr' ? 'OCR (confianza media ' + Math.round(pg.conf) + '%)' : 'texto nativo del PDF'}</div>
    ${chkHtml(d)}
    ${flow.linksHtml(d)}
    ${d.note ? `<div class="msg ok" style="background:#fffbea;border-color:#ecd98a;color:#1c2430">📝 ${esc(d.note)}</div>` : ''}
    ${evForm(d, pg)}
    ${d.kind === 'pdf' ? `<div class="row" style="margin-top:6px"><span class="m"><b>Tablas:</b></span><button class="sec" data-tblx="${d.id}:${pg.pageNo}">Extraer tablas de esta página (Excel)</button><button class="sec" data-tblx="${d.id}:0">…de todo el documento</button></div>` : ''}
    ${pg.method === 'ocr' && (d.kind === 'imagen' || d.kind === 'pdf') ? '<div><button class="sec" data-ocrrev="1">Revisar OCR (recorte + texto)</button></div>' : ''}
    ${pg.edited ? '<div class="m"><span class="tag warn">texto corregido manualmente</span> <a href="#" data-restxt="1">volver al texto extraído originalmente</a></div>' : ''}
    <pre id="pagetext">${esc(d.kind === 'correo' ? mailBody(pg.text) : pg.text) || '(sin texto)'}</pre>
    <div class="row"><button class="sec" id="markbtn" data-doc="${id}" data-page="${pg.pageNo}">★ Marcar selección como importante</button><button class="sec" id="reqbtn" data-doc="${id}" data-page="${pg.pageNo}">☑ Añadir selección como requisito</button><span class="m">Selecciona un fragmento del texto y pulsa el botón: irá a la sección «Puntos marcados» del informe.</span></div>
    <div id="marks"></div>
    <details style="margin-top:8px"><summary><b>✎ Editar este documento</b></summary>
      <div class="row" style="margin-top:6px"><label class="m">Título visible <input id="ed-title" value="${esc(d.title || '')}" style="min-width:260px"></label><label class="m">Etiquetas (separadas por comas) <input id="ed-tags" value="${esc(d.tags || '')}" style="min-width:220px"></label></div>
      <div class="row"><label class="m" style="flex:1">Nota <input id="ed-note" value="${esc(d.note || '')}" style="width:100%"></label></div>
      ${d.kind === 'correo' ? `<div class="row"><label class="m">Asunto <input id="ed-subject" value="${esc(d.subject || '')}"></label><label class="m">De <input id="ed-sender" value="${esc(d.sender || '')}"></label><label class="m">Para <input id="ed-to" value="${esc(d.to || '')}"></label><label class="m">Fecha <input id="ed-emailDate" type="datetime-local" value="${esc((d.emailDate || '').slice(0, 16))}"></label></div>` : ''}
      <div class="row"><label class="m">Proyecto <select id="ed-project">${Extras.d.projects.map(p => `<option ${p === pj(d) ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select></label></div>
      <div class="row"><button id="ed-savemeta" data-doc="${id}">Guardar datos</button></div>
      <div class="m" style="margin-top:8px">Corregir el texto de esta parte (p. ej. errores de OCR). Se reindexa al guardar; se conserva el texto original por si quieres volver a él.</div>
      <textarea id="ed-text" style="width:100%;min-height:160px;font-family:monospace">${esc(pg.text)}</textarea>
      <div class="row"><button id="ed-savetext" data-doc="${id}" data-page="${pg.pageNo}">Guardar texto corregido</button></div>
    </details>
    <div class="row" style="margin-top:6px"><button class="sec" data-act="reindex" data-id="${id}">Reindexar desde el original</button><button class="sec" data-act="exclude" data-id="${id}">Eliminar del índice</button></div>
    <div class="m"><b>Transformaciones aplicadas:</b> ${pg.steps?.length ? pg.steps.map(s => esc(s.step) + ' (' + esc(s.detail) + ')').join(' · ') : 'ninguna (texto nativo)'}</div>
    <div style="margin-top:8px">${pages.map(p => `<a href="#" data-detail="${id}" data-page="${p.pageNo}">p.${p.pageNo}</a>`).join(' · ')}</div>`;
  await renderMarks(id);
  if (!stay) { goTab('buscar'); $('#detailcard').scrollIntoView({ behavior: 'smooth' }); }
}

async function renderMarks(docId) {
  const ms = (await DB.byIndex('marks', 'docId', docId)).sort((a, b) => a.pageNo - b.pageNo || a.id - b.id), el = $('#marks'); if (!el) return;
  el.innerHTML = ms.length ? `<div class="m" style="margin-top:8px"><b>★ Puntos marcados (${ms.length})</b></div>` + ms.map(m =>
    `<div class="msg ok" style="background:#fffbea;border-color:#ecd98a;color:#1c2430">«${esc(m.text.length > 260 ? m.text.slice(0, 257) + '…' : m.text)}» <span class="m">(pág. ${m.pageNo}${m.note ? ' · nota: ' + esc(m.note) : ''})</span>
     <a href="#" data-marknote="${m.id}" title="Añadir o editar nota">✎</a> <a href="#" data-reqmark="${m.id}" title="Añadir este punto a la lista de requisitos">→ requisito</a> <a href="#" data-markdel="${m.id}" title="Quitar">✕</a></div>`).join('') : '';
}
async function addMark(docId, pageNo) {
  const pre = $('#pagetext'), sel = getSelection(), text = sel?.toString().replace(/\s+/g, ' ').trim();
  if (!text || !sel.rangeCount || !pre.contains(sel.anchorNode)) return addMsg('error', 'Selecciona primero un fragmento dentro del texto extraído.');
  await DB.put('marks', { docId, pageNo, text: text.slice(0, 1000), note: '', at: new Date().toISOString() }); await Extras.log('Punto marcado', docsById.get(docId)?.name, `parte ${pageNo}`);
  sel.removeAllRanges(); await renderMarks(docId);
}

function renderDash() {
  try { renderNews(); } catch (e) { console.warn(e); }
  const ds = [...docsById.values()].filter(inProj), ok = ds.filter(d => d.status === 'ok'), by = k => ok.filter(d => d.kind === k).length;
  const st = Extras.d.reqs.filter(r => !curProject || (docsById.get(r.docId) && inProj(docsById.get(r.docId))));
  const stale = !Store.dir ? 'No hay carpeta de datos: la copia solo existe en este navegador.' : (Store.dirty.size ? 'Cambios pendientes de guardar en disco…' : (!Store.lastSave ? 'Copia en disco aún no guardada en esta sesión.' : (Date.now() - Store.lastSave > 864e5 ? 'La última copia en disco tiene más de 24 h.' : '')));
  const edited = ok.reduce((n, d) => n + (d.edited ? 1 : 0), 0);
  $('#dash').innerHTML = `<h2>Panel · ${esc(curProject || 'todos los proyectos')}</h2><div class="row" style="gap:18px">
    <div><b style="font-size:22px">${ok.length}</b><div class="m">documentos<br>${by('pdf')} PDF · ${by('imagen')} img · ${by('correo')} correos · ${by('plano')} planos · ${by('documento')} otros</div></div>
    <div><b style="font-size:22px">${ok.reduce((n, d) => n + (d.pages || 0), 0)}</b><div class="m">páginas/partes indexadas</div></div>
    <div><b style="font-size:22px">${ds.filter(d => d.status === 'error').length}</b><div class="m">con error · ${ds.filter(d => d.status === 'papelera' && !d.trashedWith).length} en papelera</div></div>
    <div><b style="font-size:22px">${ok.filter(d => d.check?.rev).length}/${ok.length}</b><div class="m">revisados · ${ok.filter(d => d.check?.pen).length} pendientes de respuesta</div></div>
    <div><b style="font-size:22px">${st.length}</b><div class="m">requisitos · ${st.filter(r => r.status === 'pendiente').length} pendientes · ${st.filter(r => r.status === 'conflicto').length} en conflicto${panels?.overdueCount?.() ? ` · <b style="color:#b42318">${panels.overdueCount()} vencidos</b>` : ''}</div></div></div>
    ${stale ? `<div class="msg duplicado">⚠ ${esc(stale)}</div>` : ''}`;
}
async function refresh() {
  flow?.render(); renderDash(); renderAudit(); renderTrash(); renderRevs(); panels.renderReqs(); panels.renderThreads(); panels.renderOcr(); panels.updateBadges();
  const docs = [...docsById.values()].filter(d => inProj(d) && !d.hidden && d.status !== 'papelera').sort((a, b) => b.id - a.id);
  $('#docs').innerHTML = docs.length ? `<table><tr><th></th><th>#</th><th>Archivo</th><th>Tipo</th><th>Origen</th><th>Págs</th><th>Indexado</th><th title="Lista de comprobación: revisado · contrastado · valores verificados (⏳ = pendiente de respuesta)">Control</th><th>Estado</th><th>Acciones</th></tr>` +
    docs.map(d => `<tr><td>${d.status === 'ok' ? `<input type="checkbox" data-sel="${d.id}" ${selected.has(d.id) ? 'checked' : ''}>` : ''}</td><td>${d.id}</td><td>${esc(d.path ? d.path.join('/') : d.name)}${d.title ? `<div class="m">${esc(d.title)}</div>` : ''}</td><td>${d.kind}</td><td>${esc(d.via)}</td><td>${d.pages}</td><td>${fdate(d.ingestedAt)}</td><td>${d.status === 'ok' ? esc(chkLabel(d)) : ''}${d.superseded ? ' <span class="tag warn">sustituido</span>' : ''}</td>
    <td>${d.status === 'ok' ? `<a href="#" data-open="${d.id}" data-page="1">original</a>` : `<span class="tag warn">${d.status}</span>`}</td>
    <td>${d.status === 'ok' ? `<a href="#" data-detail="${d.id}" data-page="1">ver/editar</a>${d.parentId ? '' : ` · <a href="#" data-act="reindex" data-id="${d.id}">reindexar</a>`} · <a href="#" data-act="exclude" data-id="${d.id}">eliminar</a>` : d.status === 'excluido' ? `<a href="#" data-act="restore" data-id="${d.id}">restaurar</a>` : `<a href="#" data-act="exclude" data-id="${d.id}">eliminar</a>`}</td></tr>`).join('') + '</table>' : '<div class="empty">Aún no hay documentos.</div>';
  $('#rep-sel').textContent = `Informe de los seleccionados (${selected.size})`; $('#rep-sel').disabled = !selected.size;
  $('#bulk-del').textContent = `Eliminar seleccionados del índice (${selected.size})`; $('#bulk-del').disabled = !selected.size; $('#cmp-btn').disabled = selected.size !== 2; $('#cmp-btn').textContent = `Comparar versiones (${selected.size}/2)`;
  const bad = (await DB.all('log')).filter(l => l.level !== 'info').reverse().slice(0, 100);
  $('#log').innerHTML = bad.length ? bad.map(l => `<div class="msg ${l.level}"><b>${esc(l.filename)}</b> — ${esc(l.message)} <span class="m">(${fdate(l.at)})</span></div>`).join('') : '<div class="empty">Sin incidencias.</div>';
}

// ---- exportar / importar índice ----
async function buildIndexData() {
  return { app: 'feedback-web', version: 3, exportedAt: new Date().toISOString(), docs: await DB.all('docs'), pages: await DB.all('pages'), marks: await DB.all('marks'), extras: Extras.d };
}
async function exportIndex() {
  if (await download(new Blob([JSON.stringify(await buildIndexData())], { type: 'application/json' }), `feedback-indice-${new Date().toISOString().slice(0, 10)}.json`)) await Extras.log('Índice exportado', '.json');
}
async function exportEnc() {
  const pw = $('#enc-pass').value; if (pw.length < 6) return addMsg('error', 'Escribe una contraseña de al menos 6 caracteres para cifrar.');
  const bytes = await encryptBytes(pako.gzip(JSON.stringify(await buildIndexData())), pw);
  if (!await download(new Blob([bytes], { type: 'application/octet-stream' }), `feedback-indice-${new Date().toISOString().slice(0, 10)}.fbk`)) return;
  await Extras.log('Índice exportado', '.fbk cifrado');
  addMsg('ok', 'Índice cifrado guardado (.fbk). Sin la contraseña no se puede abrir: no hay forma de recuperarla.');
}
async function importIndex(file) {
  if (/\.fbp$/i.test(file.name)) return importProject(file);
  let data;
  if (/\.fbk$/i.test(file.name)) {
    const pw = $('#enc-pass').value; if (!pw) throw new Error('Escribe la contraseña en el campo «Contraseña» antes de importar el .fbk.');
    data = JSON.parse(new TextDecoder().decode(pako.ungzip(await decryptBytes(await file.arrayBuffer(), pw))));
  } else data = JSON.parse(await file.text());
  return mergeIndex(data, file.name);
}
async function mergeIndex(data, fname, blobs = new Map()) {
  if (data.app !== 'feedback-web') throw new Error('Archivo de índice no válido');
  const map = new Map(); let added = 0, skipped = 0, withOrig = 0;
  for (const d of data.docs) {
    if ((await DB.byIndex('docs', 'sha', d.sha256)).some(x => x.status === 'ok') || d.status !== 'ok') { skipped++; continue; }
    const old = d.id; delete d.id; const bl = blobs.get(old); if (d.source === 'importado' && !bl) d.sinOriginal = true; else delete d.sinOriginal;
    const nid = await DB.put('docs', d); map.set(old, nid); added++;
    if (bl) { await DB.put('blobs', new Blob([bl], { type: d.mime || '' }), nid); withOrig++; }
  }
  for (const p of data.pages) if (map.has(p.docId)) await DB.put('pages', { ...p, docId: map.get(p.docId) });
  for (const m of data.marks || []) if (map.has(m.docId)) { delete m.id; await DB.put('marks', { ...m, docId: map.get(m.docId) }); }
  for (const nid of map.values()) {   // reasigna vínculos, adjuntos y sustituciones a los nuevos identificadores
    const d = await DB.get('docs', nid); let ch = false;
    if (d.links) { d.links = d.links.filter(l => map.has(l.to)).map(l => ({ ...l, to: map.get(l.to) })); if (!d.links.length) delete d.links; ch = true; }
    if (d.parentId != null && map.has(d.parentId)) { d.parentId = map.get(d.parentId); ch = true; } else if (d.parentId != null) { d.parentId = null; ch = true; }
    if (d.superseded?.by != null) { if (map.has(d.superseded.by)) d.superseded.by = map.get(d.superseded.by); else delete d.superseded; ch = true; }
    if (ch) await DB.put('docs', d);
  }
  const x = data.extras;
  if (x) {
    await Extras.load();
    for (const p of x.projects || []) if (!Extras.d.projects.includes(p)) Extras.d.projects.push(p);
    for (const r of x.reqs || []) if (map.has(r.docId)) Extras.d.reqs.push({ ...r, id: Extras.d.nextReq++, docId: map.get(r.docId) });
    for (const q of x.searches || []) if (!Extras.d.searches.some(z => z.q === q.q && z.name === q.name)) Extras.d.searches.push(q);
    for (const [k, v] of Object.entries(x.cfg || {})) Extras.d.cfg[k] ??= v;
    await Extras.save();
  }
  await Extras.log('Índice importado', fname, `${added} añadidos, ${skipped} omitidos${withOrig ? `, ${withOrig} con original` : ''}`);
  await loadIndex(); await refresh(); await runSearch();
  addMsg('ok', `Importado: ${added} documentos añadidos, ${skipped} omitidos${withOrig ? ` (${withOrig} con su original)` : ''}. Los archivos de carpeta se abren al elegir la misma carpeta; los importados sin original solo conservan el texto.`);
}
// ---- proyecto completo cifrado (.fbp): índice + marcas + requisitos + (opcional) originales importados ----
async function exportProject() {
  const pw = $('#enc-pass').value; if (pw.length < 6) return addMsg('error', 'Escribe una contraseña de al menos 6 caracteres en el campo «Contraseña (cifrado)».');
  const proj = curProject || 'General', ds = [...docsById.values()].filter(d => inProj(d) && d.status === 'ok'); if (!ds.length) return addMsg('error', 'No hay documentos en este proyecto.');
  const ids = new Set(ds.map(d => d.id)), withOrig = $('#fbp-orig').checked, files = {}; let n = 0;
  const data = { app: 'feedback-web', version: 3, kind: 'proyecto', project: proj, exportedAt: new Date().toISOString(), docs: ds, pages: (await DB.all('pages')).filter(p => ids.has(p.docId)), marks: (await DB.all('marks')).filter(m => ids.has(m.docId)),
    extras: { projects: [proj], reqs: Extras.d.reqs.filter(r => ids.has(r.docId)), cfg: { [proj]: Extras.d.cfg[proj] || {} }, searches: [] } };
  files['index.json'] = fflate.strToU8(JSON.stringify(data));
  if (withOrig) for (const d of ds) if (d.source !== 'carpeta') { const b = await DB.get('blobs', d.id); if (b) { files['originales/' + d.id] = new Uint8Array(await b.arrayBuffer()); n++; } }
  const bytes = await encryptBytes(fflate.zipSync(files, { level: 1 }), pw);
  if (!await download(new Blob([bytes], { type: 'application/octet-stream' }), `feedback-proyecto-${proj.replace(/[^\w-]+/g, '_')}-${new Date().toISOString().slice(0, 10)}.fbp`)) return;
  await Extras.log('Proyecto exportado', proj, `.fbp cifrado · ${ds.length} documento(s)${withOrig ? `, ${n} original(es)` : ''}`);
  addMsg('ok', `Proyecto «${esc(proj)}» guardado (.fbp cifrado, ${ds.length} documentos${withOrig ? `, ${n} originales importados` : ''}). Los archivos de tus carpetas no se incluyen: se vuelven a enlazar con «Añadir carpeta…». Sin la contraseña no se puede abrir.`);
}
async function importProject(file) {
  const pw = $('#enc-pass').value; if (!pw) throw new Error('Escribe la contraseña en el campo «Contraseña (cifrado)» antes de importar el .fbp.');
  const z = fflate.unzipSync(await decryptBytes(await file.arrayBuffer(), pw)); if (!z['index.json']) throw new Error('Archivo de proyecto no válido.');
  const blobs = new Map(); for (const [k, v] of Object.entries(z)) if (k.startsWith('originales/')) blobs.set(+k.slice(11), v);
  return mergeIndex(JSON.parse(fflate.strFromU8(z['index.json'])), file.name, blobs);
}

// ---- eventos ----
document.addEventListener('click', e => {
  const t = e.target.closest('[data-open],[data-detail],[data-proc],[data-rmroot],[data-markdel],[data-marknote],[data-act],[data-restxt],[data-similar],[data-eq],[data-ocrrev],[data-inc],[data-evdel],[data-cmp],[data-tblx],[data-medit],[data-goto]'); if (!t) return;
  e.preventDefault();
  if (t.dataset.tblx) return tablesToXlsx(t.dataset.tblx);
  if (t.dataset.medit) return editIdxMeta(t.dataset.medit);
  if (t.dataset.goto) return goTab(t.dataset.goto);
  if (t.dataset.cmp) { selected.clear(); t.dataset.cmp.split(',').forEach(i => selected.add(+i)); cmpSwap = false; return compareSelected(); }
  if (t.dataset.inc != null) return addIncAsConflict(+t.dataset.inc);
  if (t.dataset.evdel) return delEvidence(t.dataset.evdel);
  if (t.dataset.eq) return Eq.ficha($('#eq-ficha'), t.dataset.eq, eqMap, docsById);
  if (t.dataset.ocrrev) return reviewOcr(+$('#detail').dataset.doc, +$('#detail').dataset.page);
  if (t.dataset.similar) return similarTo(+t.dataset.similar, +t.dataset.page);
  if (t.dataset.act) { const id = +t.dataset.id; const A = t.dataset.act;
    if (A === 'untrash') return untrash(id);
    if (A === 'purge') { const d = docsById.get(id); if (!d || !confirm(`¿Eliminar definitivamente «${d.title || d.name}»? No se podrá recuperar.`)) return; return purgeNow(id).then(async () => { await Extras.log('Eliminado definitivamente', d.name); await afterChange(); }); }
    if (A === 'relocate') return relocate(id).catch(e => addMsg('error', esc(e.message)));
    return A === 'exclude' ? excludeDoc(id) : A === 'reindex' ? reindexDoc(id) : restoreDoc(id); }
  if (t.dataset.restxt) return restorePageText(+$('#detail').dataset.doc, +$('#detail').dataset.page);
  if (t.dataset.markdel) { const m = (+t.dataset.markdel); return DB.get('marks', m).then(async x => { await DB.del('marks', m); await renderMarks(x.docId); }); }
  if (t.dataset.marknote) { const m = +t.dataset.marknote; return DB.get('marks', m).then(async x => { const n = prompt('Nota para este punto (opcional):', x.note || ''); if (n === null) return; x.note = n.trim(); await DB.put('marks', x); await renderMarks(x.docId); }); }
  if (t.dataset.rmroot) return removeRoot(+t.dataset.rmroot);
  if (t.dataset.open) openOriginal(+t.dataset.open, +t.dataset.page);
  else if (t.dataset.detail) showDoc(+t.dataset.detail, +t.dataset.page);
  else openProcessed(+t.dataset.proc, +t.dataset.page);
});
const drop = $('#drop');
drop.onclick = () => $('#file').click();
$('#file').onchange = e => { importFiles([...e.target.files], 'seleccionar'); e.target.value = ''; };
['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
drop.addEventListener('drop', e => {
  const items = [...(e.dataTransfer.items || [])].filter(i => i.kind === 'file'), ents = items.map(i => i.webkitGetAsEntry?.()).filter(Boolean);   // hay que leerlas dentro del evento
  if (ents.some(x => x.isDirectory)) return void importDropped(ents).catch(err => addMsg('error', esc(err.message)));
  const files = [...e.dataTransfer.files];
  if (files.length) importFiles(files, 'arrastrar');
  else addMsg('error', `El origen arrastrado no entregó ningún archivo (tipos recibidos: ${esc([...(e.dataTransfer.types || [])].join(', ') || 'ninguno')}). Pasa con correos arrastrados directamente desde Outlook al navegador. Arrástralos primero a una carpeta del Explorador de Windows y luego arrastra aquí los archivos o la carpeta.`);
});
$('#dirfile').onchange = e => { importFiles([...e.target.files].filter(f => ALL_EXT.includes(extOf(f.name))).map(f => ({ file: f, rel: (f.webkitRelativePath || f.name).split('/') })), 'carpeta elegida'); e.target.value = ''; };
$('#pickdir').onclick = () => $('#dirfile').click();
$('#prog-cancel').onclick = () => { cancel = true; };
document.addEventListener('paste', e => {
  const files = [...(e.clipboardData?.files || [])]; if (!files.length) return; e.preventDefault();
  importFiles(files.map((f, i) => (f.name && f.name !== 'image.png') ? f : new File([f], `pegado_${Date.now()}_${i}.${(f.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}`, { type: f.type })), 'pegar');
});
document.addEventListener('change', e => { const c = e.target.closest('[data-sel]'); if (!c) return; c.checked ? selected.add(+c.dataset.sel) : selected.delete(+c.dataset.sel); const b = $('#rep-sel'); b.textContent = `Informe de los seleccionados (${selected.size})`; b.disabled = !selected.size; $('#bulk-del').textContent = `Eliminar seleccionados del índice (${selected.size})`; $('#bulk-del').disabled = !selected.size; $('#cmp-btn').disabled = selected.size !== 2; $('#cmp-btn').textContent = `Comparar versiones (${selected.size}/2)`; });
document.addEventListener('click', e => { const b = e.target.closest('#ed-savemeta,#ed-savetext'); if (!b) return; b.id === 'ed-savemeta' ? editMeta(+b.dataset.doc) : savePageText(+b.dataset.doc, +b.dataset.page); });
document.addEventListener('mousedown', e => { if (e.target.closest('#markbtn,#reqbtn')) e.preventDefault(); });
document.addEventListener('click', async e => {
  const b = e.target.closest('#reqbtn'); if (!b) return;
  const pre = $('#pagetext'), sel = getSelection(), text = sel?.toString().replace(/\s+/g, ' ').trim();
  if (!text || !sel.rangeCount || !pre.contains(sel.anchorNode)) return addMsg('error', 'Selecciona primero un fragmento dentro del texto extraído.');
  const r = await panels.addReq({ docId: +b.dataset.doc, pageNo: +b.dataset.page, text }); sel.removeAllRanges();
  await panels.changed(); addMsg(r ? 'ok' : 'duplicado', r ? 'Añadido a la lista de requisitos (estado: pendiente).' : 'Ese texto ya está en requisitos.');
});   // no perder la selección al pulsar
document.addEventListener('click', e => { const b = e.target.closest('#markbtn'); if (b) addMark(+b.dataset.doc, +b.dataset.page); });

// ---- comparar dos versiones de un documento ----
let cmpSwap = false, cmpData = null;
async function compareSelected() {
  const ids = [...selected].filter(id => docsById.get(id)?.status === 'ok'); if (ids.length !== 2) return addMsg('error', 'Marca exactamente 2 documentos en la tabla.');
  let [x, y] = ids.map(id => docsById.get(id)).sort((p, q) => (p.emailDate || p.fileDate || '').localeCompare(q.emailDate || q.fileDate || '') || p.id - q.id);
  if (cmpSwap) [x, y] = [y, x];
  const pg = async d => (await DB.byIndex('pages', 'docId', d.id)).sort((p, q) => p.pageNo - q.pageNo);
  const r = compareDocs(await pg(x), await pg(y)); cmpData = { x, y, r };
  const nm = d => esc(d.title || d.subject || d.name), loc = o => esc((o.a || o.b).loc);
  const hs = r.ops ? hunks(r.ops) : [];
  $('#cmp').innerHTML = `<div class="row"><b>A (anterior):</b> ${nm(x)} <span class="m">${fdate(x.emailDate || x.fileDate)}</span> · <b>B (posterior):</b> ${nm(y)} <span class="m">${fdate(y.emailDate || y.fileDate)}</span><button class="sec" id="cmp-swap">Intercambiar A y B</button><button class="sec" id="cmp-xlsx">Descargar (.xlsx)</button></div>
    ${r.ops ? `<p class="m"><span class="tag" style="color:#15803d">+${r.added} líneas añadidas</span><span class="tag" style="color:#b42318">−${r.removed} líneas eliminadas</span><span class="tag">${r.same} iguales</span> · Comparación literal por líneas: un cambio de formato o de saltos de línea puede aparecer como diferencia.</p>` : '<p class="msg error">Los documentos son demasiado distintos o grandes para compararlos línea a línea.</p>'}
    <h2 style="margin-top:10px">Valores técnicos que cambian</h2>${r.values.length ? `<table><tr><th>Dónde</th><th>Categoría</th><th>Valor</th><th>Texto literal</th><th>Ubicación</th></tr>${r.values.map(v => `<tr><td>${v.side}</td><td>${esc(v.cat)}</td><td><b>${esc(v.value)}</b></td><td>${esc(v.ctx)}</td><td>${esc(String(v.page))}</td></tr>`).join('')}</table>` : '<div class="empty">Los mismos valores detectados en ambas versiones.</div>'}
    <h2 style="margin-top:10px">Cambios de texto</h2>${hs.length ? hs.map(h => `<div style="border:1px solid var(--line);border-radius:6px;margin:6px 0;padding:4px 8px;font-size:13px">${h.map(o => o.op === '=' ? `<div class="m">&nbsp;&nbsp;${esc(o.a.t)}</div>` : o.op === '-' ? `<div style="background:#fde8e6;color:#7a1b12"><span class="m">A · ${loc(o)}</span> − ${esc(o.a.t)}</div>` : `<div style="background:#e5f6ea;color:#0f5a2a"><span class="m">B · ${loc(o)}</span> + ${esc(o.b.t)}</div>`).join('')}</div>`).join('') : '<div class="empty">Sin cambios de texto.</div>'}`;
  goTab('documentos'); $('#cmpcard').hidden = false; $('#cmpcard').scrollIntoView({ behavior: 'smooth' });
  if (x.kind === 'plano' && y.kind === 'plano') cadCompare(x, y).catch(e => { $('#cmp').insertAdjacentHTML('beforeend', `<p class="m">Comparación gráfica no disponible: ${esc(e.message || e)}</p>`); });
  await Extras.log('Comparación de versiones', `${x.name} ↔ ${y.name}`, `+${r.added} −${r.removed}`);
}
document.addEventListener('click', e => {
  if (e.target.closest('#cmp-swap')) { cmpSwap = !cmpSwap; compareSelected(); }
  else if (e.target.closest('#cmp-xlsx') && cmpData) {
    const { x, y, r } = cmpData, rows = r.ops.filter(o => o.op !== '=').map(o => [o.op === '+' ? 'Añadido en B' : 'Eliminado de A', (o.a || o.b).loc, (o.a || o.b).t]);
    download(packXlsx([{ name: 'Cambios de texto', widths: [18, 16, 110], rows: [['Tipo', 'Ubicación', 'Texto literal'], ...rows] }, { name: 'Valores', widths: [12, 24, 16, 80, 16], rows: [['Dónde', 'Categoría', 'Valor', 'Texto literal', 'Ubicación'], ...r.values.map(v => [v.side, v.cat, v.value, v.ctx, String(v.page)])] }, { name: 'Documentos', widths: [8, 60], rows: [['', 'Documento'], ['A (anterior)', x.name], ['B (posterior)', y.name]] }]), `feedback-comparacion-${new Date().toISOString().slice(0, 10)}.xlsx`);
  }
});

// ---- relocalizar un original movido o renombrado ----
async function relocate(id) {
  if (DB.readonly) return addMsg('error', 'Modo solo lectura activo: no se pueden guardar cambios.');
  const d = docsById.get(id), r = roots.get(d?.rootId); if (!r?.handle) return addMsg('error', 'La carpeta de este documento no está enlazada en este equipo.');
  if (!(await ensurePerm(r.handle))) return addMsg('error', 'Sin permiso sobre la carpeta (pulsa de nuevo y acepta).');
  setStatus(`Buscando «${d.name}» en la carpeta…`, 'info'); let found = null, seen = 0;
  const walk = async (h, path) => { for await (const [n, e] of h.entries()) { if (found) return; if (e.kind === 'directory') await walk(e, [...path, n]); else { const f = await e.getFile(); if (f.size !== d.size) continue; if (++seen % 20 === 0) setStatus(`Comparando archivos (${seen})…`, 'info'); if (await sha256(await f.arrayBuffer()) === d.sha256) { found = [...path, n]; return; } } } };
  try { await walk(r.handle, []); } finally { setStatus(''); }
  if (!found) return addMsg('error', `No se encontró en la carpeta ningún archivo con el mismo contenido que «${esc(d.name)}».`);
  const old = d.path.join('/'); d.path = found; d.name = found.at(-1); d.key = `c:${r.id}:${found.join('/')}`; await DB.put('docs', d); await Extras.log('Original relocalizado', d.name, `${old} → ${found.join('/')}`);
  await afterChange(); addMsg('ok', `Encontrado: ${esc(found.join('/'))}. Ruta actualizada.`);
}
// ---- comprobador de integridad ----
async function checkIntegrity() {
  const ds = [...docsById.values()].filter(d => d.status === 'ok' && inProj(d) && !d.parentId), res = [], perm = new Map();
  setStatus('Comprobando integridad…', 'info');
  for (const d of ds) {
    let st = 'ok', note = '';
    if (d.source === 'carpeta') {
      const r = roots.get(d.rootId);
      if (!r?.handle) { st = 'sin comprobar'; note = 'carpeta no enlazada en este equipo'; }
      else {
        if (!perm.has(r.id)) perm.set(r.id, await ensurePerm(r.handle));
        if (!perm.get(r.id)) { st = 'sin comprobar'; note = 'sin permiso sobre la carpeta'; }
        else try { let h = r.handle; for (const seg of d.path.slice(0, -1)) h = await h.getDirectoryHandle(seg); const f = await (await h.getFileHandle(d.path.at(-1))).getFile();
          if (f.size !== d.size || new Date(f.lastModified).toISOString() !== d.fileDate) { st = 'modificado'; note = 'el archivo ha cambiado desde que se indexó'; } } catch { st = 'no encontrado'; note = 'el archivo ya no está en la carpeta'; }
      }
    } else if (d.sinOriginal || !(await DB.get('blobs', d.id))) { st = 'sin original'; note = 'el original no está guardado en este navegador (solo se conserva el texto)'; }
    res.push({ d, st, note });
  }
  setStatus('');
  const bad = res.filter(r => r.st !== 'ok');
  $('#integ').innerHTML = `<div class="msg ${bad.length ? 'duplicado' : 'ok'}">${res.length} documento(s) comprobados: ${res.length - bad.length} correctos · ${bad.length} con incidencias.</div>` +
    (bad.length ? `<table><tr><th>Documento</th><th>Estado</th><th>Detalle</th><th>Acciones</th></tr>${bad.map(({ d, st, note }) => `<tr><td>${esc(d.path ? d.path.join('/') : d.name)}</td><td><span class="tag warn">${st}</span></td><td>${note}</td><td>${st === 'modificado' ? `<a href="#" data-act="reindex" data-id="${d.id}">reindexar</a> · ` : ''}${st === 'no encontrado' ? `<a href="#" data-act="relocate" data-id="${d.id}" title="Busca en la carpeta un archivo con el mismo contenido (SHA-256) aunque se haya movido o renombrado">buscar en la carpeta</a> · ` : ''}<a href="#" data-act="exclude" data-id="${d.id}">eliminar</a></td></tr>`).join('')}</table>` : '');
  await Extras.log('Comprobación de integridad', '', `${bad.length} incidencia(s) de ${res.length}`);
}
$('#integ-btn').onclick = () => checkIntegrity().catch(e => { setStatus(''); addMsg('error', esc(e.message)); });
$('#cmp-btn').onclick = () => { cmpSwap = false; compareSelected(); };

// ---- duplicados en bloque ----
const dupDocs = () => [...docsById.values()].filter(d => d.status === 'duplicado' && inProj(d));
async function clearDuplicates() {
  const dups = dupDocs(), logs = (await DB.all('log')).filter(l => l.level === 'duplicado');
  if (!dups.length && !logs.length) return addMsg('ok', 'No hay duplicados en el registro.');
  if (!confirm(`¿Quitar ${dups.length} duplicado(s) del registro y de la tabla?\n\nNo se borra ningún archivo del disco; los duplicados no estaban indexados. Los archivos de carpeta seguirán reconociéndose como duplicados sin volver a mostrarse.`)) return;
  for (const d of dups) { if (d.source === 'carpeta') { d.hidden = true; await DB.put('docs', d); } else await removeDoc(d.id); }
  for (const l of logs) await DB.del('log', l.id);
  await Extras.log('Duplicados quitados del registro', `${dups.length} documento(s)`); await afterChange();
}
async function deleteDupFiles() {
  const plan = []; for (const d of dupDocs().filter(x => x.source === 'carpeta' && x.path)) { const keep = [...docsById.values()].find(x => x.sha256 === d.sha256 && x.status === 'ok'); if (keep) plan.push({ d, keep }); }
  if (!plan.length) return addMsg('ok', 'No hay archivos duplicados en carpetas enlazadas con copia original indexada.');
  const lista = plan.slice(0, 12).map(p => `• ${p.d.path.join('/')}\n   (se conserva: ${(p.keep.path || [p.keep.name]).join('/')})`).join('\n');
  if (!confirm(`Se van a BORRAR DEL DISCO ${plan.length} archivo(s) duplicado(s) exactos (mismo contenido que otro ya indexado). No van a la Papelera y no se pueden recuperar.\n\n${lista}${plan.length > 12 ? `\n… y ${plan.length - 12} más` : ''}\n\n¿Continuar?`)) return;
  let ok = 0, fail = 0; const perm = new Map();
  for (const { d, keep } of plan) {
    const r = roots.get(d.rootId); try {
      if (!r?.handle) throw new Error('carpeta no enlazada');
      if (!perm.has(r.id)) perm.set(r.id, (await r.handle.requestPermission({ mode: 'readwrite' })) === 'granted'); if (!perm.get(r.id)) throw new Error('sin permiso de escritura');
      if (keep.source === 'carpeta') { const kr = roots.get(keep.rootId); if (!kr?.handle) throw new Error('no se puede verificar la copia que se conserva'); let kh = kr.handle; for (const s of keep.path.slice(0, -1)) kh = await kh.getDirectoryHandle(s); const kf = await (await kh.getFileHandle(keep.path.at(-1))).getFile(); if (kf.size !== keep.size) throw new Error('la copia que se conserva ha cambiado'); }
      let dh = r.handle; for (const s of d.path.slice(0, -1)) dh = await dh.getDirectoryHandle(s); await dh.removeEntry(d.path.at(-1)); await removeDoc(d.id); ok++;
    } catch (e) { fail++; await DB.addLog('error', d.path.join('/'), 'No se pudo borrar el duplicado: ' + es(e.message)); }
  }
  for (const l of (await DB.all('log')).filter(l => l.level === 'duplicado')) await DB.del('log', l.id);
  await Extras.log('Duplicados borrados del disco', `${ok} archivo(s)`, fail ? `${fail} con error` : ''); addMsg(fail ? 'duplicado' : 'ok', `${ok} duplicado(s) borrados del disco${fail ? ` · ${fail} no se pudieron borrar (ver registro)` : ''}.`); await afterChange();
}
$('#dup-clear').onclick = () => clearDuplicates().catch(e => addMsg('error', esc(e.message)));
$('#dup-disk').onclick = () => deleteDupFiles().catch(e => addMsg('error', esc(e.message)));

// ---- registro de cambios ----
function renderAudit() {
  const a = Extras.d.audit.slice(-200).reverse();
  $('#audit').innerHTML = a.length ? `<table><tr><th>Fecha</th><th>Usuario/equipo</th><th>Acción</th><th>Objeto</th><th>Detalle</th></tr>${a.map(x => `<tr><td>${fdate(x.at)}</td><td>${esc(x.user)}</td><td>${esc(x.action)}</td><td>${esc(x.target)}</td><td>${esc(x.detail)}</td></tr>`).join('')}</table>` : '<div class="empty">Sin cambios registrados.</div>';
}
$('#audit-xlsx').onclick = () => { const rows = [['Fecha', 'Usuario/equipo', 'Acción', 'Objeto', 'Detalle'], ...Extras.d.audit.map(x => [x.at.replace('T', ' ').slice(0, 19), x.user, x.action, x.target || '', x.detail || ''])]; download(packXlsx([{ name: 'Registro de cambios', widths: [20, 24, 30, 40, 70], rows }]), `feedback-registro-${new Date().toISOString().slice(0, 10)}.xlsx`); };
$('#audit-csv').onclick = () => download(new Blob([Extras.auditCsv()], { type: 'text/csv;charset=utf-8' }), `feedback-registro-${new Date().toISOString().slice(0, 10)}.csv`);

// ---- plantilla del informe (por proyecto) ----
const cfgKey = () => curProject || 'General';
const cfg = () => (Extras.d.cfg[cfgKey()] ??= { co: '', no: '', rev: 'A', au: '', logo: '' });
function loadCfg() { fillTpl(); const c = cfg(); $('#rc-co').value = c.co; $('#rc-no').value = c.no; $('#rc-rev').value = c.rev; $('#rc-au').value = c.au || Extras.user().replace('(sin nombre)', ''); $('#rc-wm').value = c.wm || ''; $('#rc-cl').value = c.cl || ''; $('#rc-logoprev').innerHTML = c.logo ? `<img src="${c.logo}" style="height:32px;vertical-align:middle">` : ''; }
for (const [id, k] of [['rc-co', 'co'], ['rc-no', 'no'], ['rc-rev', 'rev'], ['rc-au', 'au'], ['rc-wm', 'wm'], ['rc-cl', 'cl']]) $('#' + id).onchange = async e => { cfg()[k] = e.target.value.trim(); await Extras.save(); refreshReport(); };
$('#rc-revup').onclick = async () => { const c = cfg(), r = c.rev || 'A'; c.rev = /^\d+$/.test(r) ? String(+r + 1) : r.length === 1 && /[A-Y]/i.test(r) ? String.fromCharCode(r.charCodeAt(0) + 1) : r + '+'; await Extras.save(); loadCfg(); await Extras.log('Nueva revisión de informe', cfgKey(), c.rev); refreshReport(); };
const TPL_F = ['co', 'no', 'rev', 'au', 'wm', 'cl', 'logo'];
function fillTpl() { const t = Extras.d.tpls || []; $('#tpl').innerHTML = '<option value="">(elegir plantilla…)</option>' + t.map((x, i) => `<option value="${i}">${esc(x.name)}</option>`).join(''); }
$('#tpl').onchange = async e => { const t = (Extras.d.tpls || [])[+e.target.value]; if (!t) return; const c = cfg(); for (const f of TPL_F) c[f] = t.cfg[f] ?? ''; await Extras.save(); await Extras.log('Plantilla de informe aplicada', t.name); loadCfg(); refreshReport(); e.target.value = ''; };
$('#tpl-save').onclick = async () => { const n = (prompt('Nombre de la plantilla (cliente o proyecto):', curProject || '') || '').trim(); if (!n) return; const c = cfg(), snap = {}; for (const f of TPL_F) snap[f] = c[f] ?? ''; (Extras.d.tpls ||= []); const i = Extras.d.tpls.findIndex(x => x.name.toLowerCase() === n.toLowerCase()); if (i >= 0) Extras.d.tpls[i] = { name: n, cfg: snap }; else Extras.d.tpls.push({ name: n, cfg: snap }); await Extras.save(); await Extras.log('Plantilla de informe guardada', n); fillTpl(); addMsg('ok', `Plantilla «${esc(n)}» guardada.`); };
$('#tpl-del').onclick = async () => { const t = Extras.d.tpls || []; if (!t.length) return addMsg('error', 'No hay plantillas guardadas.'); const n = prompt('Nombre exacto de la plantilla a borrar:\n' + t.map(x => x.name).join('\n')); if (!n) return; const i = t.findIndex(x => x.name.toLowerCase() === n.trim().toLowerCase()); if (i < 0) return addMsg('error', 'No existe una plantilla con ese nombre.'); t.splice(i, 1); await Extras.save(); fillTpl(); };
$('#rc-logoclear').onclick = async () => { cfg().logo = ''; await Extras.save(); loadCfg(); refreshReport(); };
$('#rc-logo').onchange = async e => {
  const f = e.target.files[0]; if (!f) return;
  const img = await createImageBitmap(f), k = Math.min(1, 300 / img.width, 100 / img.height), cv = document.createElement('canvas'); cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
  cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height); cfg().logo = cv.toDataURL('image/png'); cfg().lw = Math.round(cv.width / 2); cfg().lh = Math.round(cv.height / 2); await Extras.save(); loadCfg(); refreshReport(); e.target.value = '';
};

// ---- informe resumen ----
let reportModel = null, reportSpec = null;   // reportSpec: 'sel' | 'res' | 'all' (para regenerar tras editar/eliminar)
const QSPEC = {
  pend: ['pendientes de revisar', () => [...docsById.values()].filter(d => inProj(d) && d.status === 'ok' && !d.parentId && !d.check?.rev).map(d => d.id)],
  nov: ['novedades de los últimos 7 días', () => [...docsById.values()].filter(d => inProj(d) && d.status === 'ok' && d.ingestedAt && Date.now() - new Date(d.ingestedAt) < 7 * 864e5).map(d => d.id)],
  ocrd: ['documentos con OCR de baja confianza', async () => { const ids = new Set(); for (const p of await DB.all('pages')) if (p.method === 'ocr' && p.conf != null && p.conf < LOW_CONF && inProj(docsById.get(p.docId) || {})) ids.add(p.docId); return [...ids]; }],
  marc: ['documentos con puntos marcados ★', async () => [...new Set((await DB.all('marks')).map(m => m.docId))].filter(id => docsById.get(id) && inProj(docsById.get(id)))],
  conf: ['documentos con comprobaciones pendientes', () => [...docsById.values()].filter(d => inProj(d) && d.status === 'ok' && d.check?.pen).map(d => d.id)],
};
const SPEC = { ...QSPEC, sel: ['documentos seleccionados', () => [...selected]], res: ['resultados de la búsqueda actual', () => lastResultIds], all: ['todos los documentos indexados' + (curProject ? ` (proyecto ${curProject})` : ''), () => [...docsById.values()].filter(inProj).map(d => d.id)] };
async function makeReport(spec, quiet) {
  const [scope0, get] = SPEC[spec]; reportSpec = spec; const scope = QSPEC[spec] ? 'informe rápido: ' + scope0 : spec === 'all' ? 'todos los documentos indexados' + (curProject ? ` (proyecto ${curProject})` : '') : scope0;
  const ids = (await get()).filter(id => docsById.get(id)?.status === 'ok');
  if (!ids.length) { $('#reportcard').hidden = true; reportModel = null; return quiet ? null : addMsg('error', 'No hay documentos indexados para el informe.'); }
  ids.sort((a, b) => ((docsById.get(a).parentId ?? a) - (docsById.get(b).parentId ?? b)) || a - b);   // cada correo seguido de sus adjuntos
  const items = [];
  for (const id of ids) {
    const doc = docsById.get(id);
    items.push({ doc, parent: doc.parentId ? docsById.get(doc.parentId) : null,
      pages: (await DB.byIndex('pages', 'docId', id)).sort((a, b) => a.pageNo - b.pageNo),
      marks: (await DB.byIndex('marks', 'docId', id)).sort((a, b) => a.pageNo - b.pageNo || a.id - b.id) });
  }
  const reqs = panels.reqsInProj().filter(r => docsById.get(r.docId)?.status === 'ok').map(r => { const d = docsById.get(r.docId); return { id: r.id, text: r.text, doc: d.title || d.subject || d.name, loc: 'pág. ' + r.pageNo, status: r.status, group: [r.group, r.link && 'Vinculado a: ' + r.link, r.owner && 'Resp.: ' + r.owner, r.due && 'Vence: ' + r.due].filter(Boolean).join(' · '), note: r.note || '' }; });
  reportModel = buildModel({ reqs, header: { project: cfgKey(), ...cfg() }, items, scope, opts: { auto: $('#rep-auto').checked, compare: $('#rep-cmp').checked }, rootName: id => roots.get(id)?.name });
  $('#reportcard').hidden = false; $('#reportframe').srcdoc = renderHtml(reportModel);
  if (!quiet) { goTab('informes'); $('#reportcard').scrollIntoView({ behavior: 'smooth' }); }
}
const refreshReport = () => reportSpec && !$('#reportcard').hidden ? makeReport(reportSpec, true) : null;
$('#rep-sel').onclick = () => makeReport('sel');
$('#rep-res').onclick = () => makeReport('res');
$('#rep-all').onclick = () => makeReport('all');
const exporter = (id, ext, fn) => { $('#' + id).onclick = async () => { if (!reportModel) return; const b = $('#' + id); b.disabled = true;
  try { download(await fn(reportModel), reportName(ext)); await Extras.log('Informe exportado', '.' + ext, `${reportModel.count} doc., rev. ${reportModel.header?.rev || ''}`); } catch (e) { addMsg('error', `No se pudo generar el .${ext}: ${e.message}`); } b.disabled = false; } };
exporter('rep-docx', 'docx', toDocx); exporter('rep-pdf', 'pdf', toPdf); exporter('rep-xlsx', 'xlsx', toXlsx);
$('#rep-print').onclick = () => { const w = $('#reportframe').contentWindow; w.focus(); w.print(); };

$('#pick').onclick = pickFolder;
$('#scan').onclick = () => scan();
let autoTimer = null;
function setAuto() {
  clearInterval(autoTimer); const on = $('#auto').checked, sec = +$('#autoint').value;
  try { localStorage.setItem('fb-auto', JSON.stringify({ on, sec })); } catch { /* sin almacenamiento: no pasa nada */ }
  if (!on) $('#autohint').textContent = '';
  if (on) autoTimer = setInterval(() => { if (!busy && roots.size) scan(true); }, sec * 1000);
}
$('#auto').onchange = $('#autoint').onchange = setAuto;
try { const a = JSON.parse(localStorage.getItem('fb-auto') || 'null'); if (a) { $('#auto').checked = !!a.on; if ([...$('#autoint').options].some(o => +o.value === a.sec)) $('#autoint').value = a.sec; } } catch { /* ignorar */ }
setAuto();
$('#cancel').onclick = () => { cancel = true; };
$('#sf').onsubmit = e => { e.preventDefault(); runSearch(); };
$('#ftype').onchange = $('#sort').onchange = $('#grp').onchange = $('#fz').onchange = $('#sust').onchange = () => runSearch();
$('#bulk-del').onclick = bulkDelete; $('#export').onclick = exportIndex; $('#fbp-export').onclick = () => exportProject().catch(e => addMsg('error', esc(e.message))); $('#export-enc').onclick = () => exportEnc().catch(e => addMsg('error', esc(e.message))); $('#export2').onclick = exportIndex;
$('#import').onchange = async e => { try { await importIndex(e.target.files[0]); } catch (err) { addMsg('error', esc(err.message)); } e.target.value = ''; };
$('#wipe').onclick = async () => {
  if (!confirm('Se borrará el índice, las marcas y los archivos importados de este navegador y TAMBIÉN la copia en la carpeta de datos (si la hay). No se toca ninguna carpeta de documentos ni ningún original. ¿Continuar?')) return;
  await DB.wipe(); await Extras.reset(); await loadIndex(); await refresh(); await runSearch();
};

// ---- base de datos en disco ----
Store.getRoots = () => [...roots.values()].map(r => ({ id: r.id, name: r.name, project: r.project }));
Store.setGhosts = async list => { for (const r of list) if (!roots.has(r.id)) roots.set(r.id, { id: r.id, name: r.name, handle: null, project: r.project }); renderRoots(); await saveRoots(); };
Store.onStatus = t => { $('#datastatus').textContent = t; };
async function afterRestore(n) {
  await loadIndex(); renderRoots(); await refresh(); await runSearch();
  addMsg('ok', `Copia restaurada desde la carpeta de datos: ${n} documentos. Las carpetas de documentos hay que volver a elegirlas con «Añadir carpeta…» (se reconocen por su nombre).`);
}
async function pickDataDir() {
  if (!window.showDirectoryPicker) return addMsg('error', 'Este navegador no permite elegir carpetas. Usa Edge o Chrome.');
  try {
    if (!(await Store.pick())) return;
    if (!(await Store.perm(true))) return addMsg('error', 'Sin permiso de escritura sobre la carpeta de datos.');
    const has = await Store.hasData();
    if (has && (!docsById.size || confirm('La carpeta ya contiene una copia de FEEDBACK.\n\nAceptar = CARGAR esa copia (sustituye el índice actual de este navegador).\nCancelar = CONSERVAR el índice actual y copiarlo a la carpeta (sustituye lo que hubiera allí).'))) await afterRestore(await Store.restore());
    else { if (has) await Store.wipeDir(); await Store.snapshotAll(true); addMsg('ok', 'Copia en disco creada. A partir de ahora se guarda sola tras cada cambio.'); }
  } catch (e) { addMsg('error', esc(e.message)); }
}
$('#dd-pick').onclick = pickDataDir;
async function renderVersions() {
  const vs = await Store.listVersions(), f = n => n.replace(/^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d).*$/, '$3/$2/$1 $4:$5');
  $('#ver').innerHTML = vs.length ? vs.map(v => `<option value="${v.name}">${f(v.name)} · ${Math.round(v.size / 1024)} KB</option>`).join('') : '<option value="">(sin versiones)</option>';
  $('#ver-restore').disabled = !vs.length;
}
Store.onVersions = renderVersions;
$('#ver-save').onclick = async () => { if (!Store.dir) return pickDataDir(); try { await Store.writeVersion('manual'); await Extras.log('Versión guardada', 'manual'); addMsg('ok', 'Versión guardada. Se conservan las últimas ' + Store.KEEP + '.'); } catch (e) { addMsg('error', esc(e.message)); } };
$('#ver-restore').onclick = async () => {
  const n = $('#ver').value; if (!n || !confirm('Se sustituirá el índice actual por el de la versión elegida (antes se guarda una versión de seguridad del estado actual, por si quieres deshacerlo). ¿Continuar?')) return;
  try { const k = await Store.restoreVersion(n); await afterRestore(k); await Extras.log('Versión restaurada', n); } catch (e) { addMsg('error', esc(e.message)); }
};
$('#dd-save').onclick = async () => { if (!Store.dir) return pickDataDir(); try { if (await Store.snapshotAll(true)) addMsg('ok', 'Copia completa guardada en la carpeta de datos.'); } catch (e) { addMsg('error', esc(e.message)); } };
$('#dd-restore').onclick = async () => {
  if (!Store.dir) return pickDataDir();
  if (docsById.size && !confirm('Se sustituirá el índice actual del navegador por la copia de la carpeta de datos. ¿Continuar?')) return;
  try { await afterRestore(await Store.restore()); } catch (e) { addMsg('error', esc(e.message)); }
};
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') Store.flush().catch(() => {}); });

let flow;
const panels = initPanels({ setPageText, openViewer, getFile: id => getFileOfDoc(docsById.get(id)), afterChange: () => afterChange(), $, esc, DB, docsById, inProj, pj, fdate, addMsg, runSearch, refreshReport: () => refreshReport(), download, getProject: () => curProject, readSpec, writeSpec, renderDash: () => renderDash() });
flow = initFlow({ $, esc, docsById, inProj, selected, addMsg, fdate, showDoc: (...x) => showDoc(...x), afterChange: () => afterChange(), refresh: () => refresh() });
// ---- cabecera: proyecto, usuario, tema ----
$('#proj').onchange = async e => { curProject = e.target.value; localStorage.setItem('fb-proj', curProject); selected.clear(); await refresh(); await runSearch(); await refreshReport(); loadCfg(); };
$('#projnew').onclick = async () => {
  const n = (prompt('Nombre del nuevo proyecto o buque:') || '').trim(); if (!n) return;
  if (Extras.d.projects.some(p => p.toLowerCase() === n.toLowerCase())) return addMsg('error', 'Ya existe un proyecto con ese nombre.');
  Extras.d.projects.push(n); await Extras.log('Proyecto creado', n); curProject = n; localStorage.setItem('fb-proj', n); fillProjects(); await refresh(); await runSearch(); loadCfg();
};
$('#user').value = localStorage.getItem('fb-user') || ''; $('#user').onchange = e => { localStorage.setItem('fb-user', e.target.value.trim()); };
const setTheme = t => { document.documentElement.dataset.theme = t; localStorage.setItem('fb-theme', t); $('#theme').textContent = t === 'dark' ? '☀' : '🌙'; };
setTheme(localStorage.getItem('fb-theme') || 'light'); $('#theme').onclick = () => setTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
const TABS = ['inicio', 'buscar', 'requisitos', 'informes', 'equipos', 'documentos', 'datos'];
let curRes = -1;
function moveRes(delta) {
  const rs = [...document.querySelectorAll('#results .res')]; if (!rs.length) return false;
  curRes = Math.min(rs.length - 1, Math.max(0, curRes + delta)); rs.forEach((r, i) => r.classList.toggle('cur', i === curRes)); rs[curRes].scrollIntoView({ block: 'nearest' }); return true;
}
const curRow = () => document.querySelectorAll('#results .res')[curRes];
document.addEventListener('keydown', e => {
  const typing = /INPUT|TEXTAREA|SELECT/.test(e.target.tagName) || e.target.isContentEditable, v = $('#viewer'), inViewer = v && !v.hidden && getComputedStyle(v).display !== 'none';
  if (e.key === '/' && !typing) { e.preventDefault(); goTab('buscar'); $('#q').focus(); $('#q').select(); }
  else if (e.key === 'Escape') { if ($('#help').open) $('#help').close(); else if (typing) e.target.blur(); else if (!$('#detailcard').hidden) $('#detailcard').hidden = true; }
  else if (e.altKey && e.key.toLowerCase() === 'r') { e.preventDefault(); makeReport('res'); }
  else if (e.altKey && e.key.toLowerCase() === 'g') { e.preventDefault(); exportIndex(); }
  else if (e.altKey && /^[1-6]$/.test(e.key)) { e.preventDefault(); goTab(TABS[+e.key - 1]); }
  else if (e.key === 'ArrowDown' && e.target.id === 'q' && $('#results .res')) { e.preventDefault(); e.target.blur(); curRes = -1; moveRes(1); }
  else if (!typing && !inViewer && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const onSearch = document.querySelector('[data-tab=buscar].on');
    if (e.key === '?') { e.preventDefault(); $('#help').showModal(); }
    else if (onSearch && (e.key === 'ArrowDown' || e.key === 'j')) { if (moveRes(1)) e.preventDefault(); }
    else if (onSearch && (e.key === 'ArrowUp' || e.key === 'k')) { if (moveRes(-1)) e.preventDefault(); }
    else if (onSearch && curRow() && (e.key === 'Enter' || e.key === 'o' || e.key === 's')) {
      const sel = e.key === 'o' ? '[data-open]' : e.key === 's' ? '[data-similar]' : '[data-detail]'; const a = curRow().querySelector(sel) || curRow().querySelector('[data-open]'); if (a) { e.preventDefault(); a.click(); }
    }
    else if (onSearch && !$('#detailcard').hidden && (e.key === '[' || e.key === ']')) {   // parte anterior / siguiente del documento abierto
      const links = [...document.querySelectorAll('#detail > div:last-child [data-detail]')], cur = +$('#detail').dataset.page, i = links.findIndex(x => +x.dataset.page === cur), n = links[i + (e.key === ']' ? 1 : -1)]; if (n) { e.preventDefault(); n.click(); }
    }
  }
});


// ---- revisiones de un mismo documento (por el nombre del archivo) ----
const fkCache = new WeakMap(), fk = d => { if (!fkCache.has(d)) fkCache.set(d, famKey(d.name)); return fkCache.get(d); };
const sameFamily = (a, b) => a.id !== b.id && b.status === 'ok' && !b.parentId && (b.project || '') === (a.project || '') && a.kind === b.kind && extOf(a.name) === extOf(b.name) && fk(a) && fk(a) === fk(b) && a.sha256 !== b.sha256;
const revHints = [];
function flushRevHints() {
  for (const h of revHints.splice(0)) {
    const n = docsById.get(h.id), o = docsById.get(h.prev); if (!n || !o) continue;
    addMsg('duplicado', `<b>${esc(n.name)}</b> parece otra <b>revisión</b> de «${esc(o.name)}»${revOf(n.name) || revOf(o.name) ? ` (${esc(revOf(o.name) || '—')} → ${esc(revOf(n.name) || '—')})` : ''}. <a href="#" data-cmpids="${o.id},${n.id}">Comparar</a> · <a href="#" data-sup="${o.id}" data-by="${n.id}">marcar la anterior como sustituida</a>`);
  }
}
function renderRevs() {
  const gs = revGroups([...docsById.values()].filter(d => inProj(d) && !d.hidden && !d.parentId));
  $('#revs').innerHTML = gs.length ? gs.map(g => `<div style="margin:8px 0"><b>${esc(g.at(-1).d.name.replace(/\.[^.]+$/, ''))}</b> <span class="m">${g.length} versiones detectadas por el nombre del archivo</span>
    <table><tr><th>Rev.</th><th>Archivo</th><th>Fecha</th><th>Estado</th><th></th></tr>${g.map(({ d, rev }, i) => `<tr><td>${esc(rev || '—')}</td><td><a href="#" data-detail="${d.id}" data-page="1">${esc(d.path ? d.path.join('/') : d.name)}</a></td><td>${fdate(d.emailDate || d.fileDate)}</td>
      <td>${d.superseded ? '<span class="tag warn">sustituido</span>' : i === g.length - 1 ? '<span class="tag">última</span>' : ''}</td>
      <td>${i ? `<a href="#" data-cmpids="${g[i - 1].d.id},${d.id}">comparar con la anterior</a>` : ''}${i < g.length - 1 && !d.superseded ? ` · <a href="#" data-sup="${d.id}" data-by="${g.at(-1).d.id}">marcar sustituido</a>` : ''}${d.superseded ? ` · <a href="#" data-unsup="${d.id}">quitar marca</a>` : ''}</td></tr>`).join('')}</table></div>`).join('')
    : '<div class="empty">No hay documentos con varias revisiones (mismo nombre con Rev. A/B, v1/v2, R1/R2… y contenido distinto).</div>';
}
document.addEventListener('click', async e => {
  const c = e.target.closest('[data-cmpids]'), su = e.target.closest('[data-sup]'), un = e.target.closest('[data-unsup]'); if (!c && !su && !un) return; e.preventDefault();
  if (c) { const [a, b] = c.dataset.cmpids.split(',').map(Number); selected.clear(); selected.add(a); selected.add(b); cmpSwap = false; await refresh(); return compareSelected(); }
  const d = docsById.get(+(su || un).dataset[su ? 'sup' : 'unsup']); if (!d) return;
  if (su) { d.superseded = { by: +su.dataset.by, user: Extras.user(), at: new Date().toISOString() }; await Extras.log('Marcado como sustituido', d.name, `por #${su.dataset.by}`); } else { delete d.superseded; await Extras.log('Marca de sustituido quitada', d.name); }
  await DB.put('docs', d); await afterChange();
});

// ---- matriz de trazabilidad ----
let mxRows = [];
async function renderMatrix() {
  const reqs = panels.reqsInProj().filter(r => docsById.get(r.docId)); if (!reqs.length) { $('#mx').innerHTML = '<div class="empty">No hay requisitos en este proyecto.</div>'; mxRows = []; return; }
  setStatus('Generando matriz de trazabilidad…', 'info');
  const okDoc = d => d.status === 'ok' && inProj(d);
  const related = async r => { const t = topTerms(r.text, 8); return t.length < 3 ? [] : mini.search({ combineWith: 'OR', queries: t }, { prefix: false, fuzzy: false }).filter(h => okDoc(docsById.get(h.docId))).slice(0, 8).map(h => ({ docId: h.docId, pageNo: h.pageNo })); };
  try { mxRows = await buildMatrix({ reqs, docsById, DB, okDoc, related }); } finally { setStatus(''); }
  const link = (id, pg, lab) => { const d = docsById.get(id); return d ? `<a href="#" data-detail="${id}" data-page="${pg}">${esc(d.title || d.name)}</a> <span class="m">${esc(lab)}</span>` : ''; };
  $('#mx').innerHTML = `<table><tr><th>#</th><th>Requisito (literal)</th><th>Origen</th><th>Estado</th><th>Aparece con el mismo texto en</th><th>Menciones relacionadas <span class="m">(aproximadas: revisar)</span></th><th>Evidencias</th><th>Cumplimiento</th><th>Control del origen</th></tr>${mxRows.map(({ r, origin, same, rel }) =>
    `<tr><td>${r.id}</td><td>${esc(r.text.length > 220 ? r.text.slice(0, 217) + '…' : r.text)}</td><td>${link(r.docId, r.pageNo, 'pág. ' + r.pageNo)}</td><td>${esc(r.status)}${r.due ? `<div class="m">vence ${esc(r.due)}</div>` : ''}</td>
    <td>${same.length ? same.map(x => link(x.docId, x.pageNo, x.label)).join('<br>') : '<span class="m">solo en el origen</span>'}</td><td>${rel.length ? rel.map(x => link(x.docId, x.pageNo, 'pág. ' + x.pageNo)).join('<br>') : '<span class="m">—</span>'}</td><td>${(r.ev || []).length ? r.ev.map((x, i) => `<span style="color:${VERD[x.v][1]}">${VERD[x.v][0]}</span> ${link(x.docId, x.pageNo, 'pág. ' + x.pageNo)}${x.note ? ` <span class="m">${esc(x.note)}</span>` : ''} <a href="#" data-evdel="${r.id}:${i}" title="Quitar">✕</a>`).join('<br>') : '<span class="m">—</span>'}</td><td><b>${complianceOf(r)}</b></td><td>${esc(origin ? chkLabel(origin) : '')}</td></tr>`).join('')}</table>
    <div class="m" style="margin-top:6px">${(() => { const c = { cumple: 0, 'no cumple': 0, dudoso: 0, 'sin evidencia': 0 }; mxRows.forEach(m => c[complianceOf(m.r)]++); return `Cumplimiento: ${c.cumple} cumple · ${c['no cumple']} no cumple · ${c.dudoso} dudoso · ${c['sin evidencia']} sin evidencia. `; })()}«Mismo texto» = el fragmento literal del requisito se encuentra tal cual en esa página. «Relacionadas» = páginas que comparten sus palabras más características; es solo una ayuda de búsqueda, no una conclusión.</div>`;
  $('#mx-xlsx').disabled = false;
}
$('#mx-go').onclick = () => renderMatrix().catch(e => { setStatus(''); addMsg('error', esc(e.message)); });
$('#mx-xlsx').onclick = () => {
  if (!mxRows.length) return;
  const nm = id => { const d = docsById.get(id); return d ? (d.title || d.subject || d.name) : '(eliminado)'; }, f = (id, pg, lab) => `${nm(id)} (${lab || 'pág. ' + pg})`;
  const docs = [...docsById.values()].filter(d => d.status === 'ok' && inProj(d)), ck = (d, k) => d.check?.[k] ? `${d.check[k].by} · ${fdate(d.check[k].at)}` : '';
  download(packXlsx([
    { name: 'Matriz de trazabilidad', widths: [6, 70, 34, 8, 14, 22, 12, 60, 60, 60, 14, 12], rows: [['#', 'Requisito (literal)', 'Documento de origen', 'Pág.', 'Estado', 'Concepto', 'Vence', 'Aparece con el mismo texto en', 'Menciones relacionadas (aproximadas)', 'Evidencias (veredicto · documento · pág.)', 'Cumplimiento', 'Control del origen'],
      ...mxRows.map(({ r, origin, same, rel }) => [String(r.id), r.text, nm(r.docId), String(r.pageNo), r.status, r.group || '', r.due || '', same.map(x => f(x.docId, x.pageNo, x.label)).join('; '), rel.map(x => f(x.docId, x.pageNo)).join('; '), (r.ev || []).map(x => `${VERD[x.v][0]} · ${f(x.docId, x.pageNo)}${x.note ? ' · ' + x.note : ''}`).join('; '), complianceOf(r), origin ? chkLabel(origin) : ''])] },
    { name: 'Lista de comprobación', widths: [50, 28, 28, 28, 28, 14], rows: [['Documento', 'Revisado', 'Contrastado con otros documentos', 'Valores verificados contra el original', 'Pendiente de respuesta', 'Sustituido'],
      ...docs.map(d => [d.title || d.path?.join('/') || d.name, ck(d, 'rev'), ck(d, 'con'), ck(d, 'val'), ck(d, 'pen'), d.superseded ? 'sí' : ''])] },
  ]), `feedback-matriz-trazabilidad-${new Date().toISOString().slice(0, 10)}.xlsx`); Extras.log('Matriz de trazabilidad exportada', '.xlsx', `${mxRows.length} requisitos`);
};
$('#trash-empty').onclick = async () => {
  const t = [...docsById.values()].filter(d => d.status === 'papelera' && !d.trashedWith && inProj(d)); if (!t.length || !confirm(`¿Eliminar definitivamente los ${t.length} documento(s) de la papelera? No se podrán recuperar.`)) return;
  for (const d of t) await purgeNow(d.id); await Extras.log('Papelera vaciada', `${t.length} documento(s)`); await afterChange();
};

// ---- errores no controlados: siempre en castellano ----
const errWhere = st => { const m = String(st || '').match(/(js\/[\w.-]+\.js):(\d+)/); return m ? ` [${m[1]}:${m[2]}]` : ''; };
addEventListener('error', e => { if (e.message && !/ResizeObserver/.test(e.message)) { console.error(e.error || e.message); DB.addLog('error', '(error no controlado)', String(e.message) + ' · ' + String(e.error?.stack || e.filename + ':' + e.lineno).slice(0, 900)).catch(() => {}); addMsg('error', 'Error inesperado: ' + esc(es(e.message)) + esc(e.filename ? ` [${e.filename.split('/').slice(-2).join('/')}:${e.lineno}]` : errWhere(e.error?.stack))); } });
addEventListener('unhandledrejection', e => { const m = e.reason?.message || String(e.reason || ''); if (m) { console.error(e.reason); DB.addLog('error', '(error no controlado)', String(m) + ' · ' + String(e.reason?.stack || '').slice(0, 900)).catch(() => {}); addMsg('error', 'Error inesperado: ' + esc(es(m)) + esc(errWhere(e.reason?.stack))); } });

// ---- arranque ----
(async () => {
  await DB.open(); await Lock.gate(); Lock.init(); await loadIndex();
  await Store.init(); DB.onChange = (...a) => Store.hook(...a); Store.checkMigration().catch(() => {});
  navigator.storage?.persist?.();
  if (!window.showDirectoryPicker) $('#nofs').hidden = false;
  let saved = await DB.get('meta', 'folders');
  if (!saved) { const old = await DB.get('meta', 'folder'); saved = old ? [{ id: 1, name: old.name, handle: old.handle }] : []; }
  for (const r of saved) roots.set(r.id, r);
  renderRoots();
  if (!docsById.size && Store.dir) {   // el navegador ha perdido sus datos: restaurar desde la copia en disco si hay permiso
    try {
      if ((await Store.perm(false)) && (await Store.hasData())) await afterRestore(await Store.restore());
      else if (await Store.hasData().catch(() => false)) Store.status('hay una copia: pulsa «Restaurar desde la carpeta»');
    } catch { /* se mostrará el estado */ }
  }
  window.__feedback = { Store, setDataDir: h => { Store.dir = h; Store.status(); }, addRoot: h => addRoot(h, false), scan, importFiles, ready: true };   // gancho para pruebas automáticas
  await autoPurge().catch(() => {}); loadCfg(); await refresh(); await runSearch(); renderVersions();
})();

// ---- Equipos / etiquetas técnicas ----
let eqMap = new Map();
async function eqRefresh() { $('#eq-list').innerHTML = '<div class="m">Calculando…</div>'; eqMap = await Eq.buildIndex(docsById, inProj); Eq.renderList($('#eq-list'), eqMap, docsById, $('#eq-q').value, $('#eq-kind').value); $('#eq-ficha').innerHTML = ''; }
$('#eq-go').onclick = eqRefresh; $('#eq-q').oninput = $('#eq-kind').onchange = () => Eq.renderList($('#eq-list'), eqMap, docsById, $('#eq-q').value, $('#eq-kind').value);
document.querySelector('[data-go=equipos]').addEventListener('click', () => { if (!eqMap.size) eqRefresh(); });
// ---- Revisión asistida del OCR ----
async function reviewOcr(id, pageNo) {
  const d = docsById.get(id), f = await getFileOfDoc(d), ext = extOf(d.name);
  const makeCanvas = async () => {
    if (d.kind === 'pdf') { const pdf = await openPdfDoc(await f.arrayBuffer()).promise, pg = await pdf.getPage(pageNo), sc = Math.min(4.2, 4200 / Math.max(pg.view[2] - pg.view[0], pg.view[3] - pg.view[1])), v = pg.getViewport({ scale: sc }), c = document.createElement('canvas'); c.width = Math.floor(v.width); c.height = Math.floor(v.height); await pg.render({ canvasContext: c.getContext('2d'), viewport: v }).promise; return c; }
    const c = document.createElement('canvas');
    if (ext === 'tif' || ext === 'tiff') { const buf = await f.arrayBuffer(), ifd = UTIF.decode(buf)[0]; UTIF.decodeImage(buf, ifd); c.width = ifd.width; c.height = ifd.height; c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(UTIF.toRGBA8(ifd)), ifd.width, ifd.height), 0, 0); return c; }
    const bm = await createImageBitmap(f); c.width = bm.width; c.height = bm.height; c.getContext('2d').drawImage(bm, 0, 0); return c;
  };
  return openOcrReview({ docId: id, pageNo, name: d.title || d.name, makeCanvas, getText: async () => (await DB.get('pages', [id, pageNo])).text, setText: t => setPageText(id, pageNo, t) });
}

async function cadCompare(x, y) {
  const { cadScene, diffScenes } = await import('./cadview.js'), u = async d => new Uint8Array(await (await getFileOfDoc(d)).arrayBuffer());
  const [sa, sb] = [await cadScene(extOf(x.name), await u(x)), await cadScene(extOf(y.name), await u(y))], r = diffScenes(sa, sb);
  const box = document.createElement('div'); box.innerHTML = `<h2 style="margin-top:10px">Comparación gráfica del dibujo</h2><p class="m"><span class="tag" style="color:#b42318">rojo: ${r.onlyA} trazo(s) solo en A</span><span class="tag" style="color:#15803d">verde: ${r.onlyB} trazo(s) solo en B</span><span class="tag">gris: ${r.both} comunes</span> · coordenadas redondeadas: un desplazamiento mínimo cuenta como cambio.</p>
    <p class="m"><b>Textos eliminados:</b> ${r.textsRemoved.slice(0, 40).map(esc).join(' · ') || '—'}<br><b>Textos añadidos:</b> ${r.textsAdded.slice(0, 40).map(esc).join(' · ') || '—'}</p>`;
  r.canvas.style.cssText = 'max-width:100%;border:1px solid var(--line);background:#fff'; box.appendChild(r.canvas); $('#cmp').appendChild(box);
}

$('#rep-quick').onchange = e => { const v = e.target.value; e.target.value = ''; if (v) makeReport(v); };
// ---- copia de seguridad: aviso y salud del índice ----
{
  const _log = Extras.log.bind(Extras); Extras.log = async (a, ...r) => { if (/exportad/i.test(a)) try { localStorage.setItem('fb-lastcopy', String(Date.now())); } catch { /* nada */ } return _log(a, ...r); };
  const days = () => +(localStorage.getItem('fb-bkdays') ?? 7), last = () => +(localStorage.getItem('fb-lastcopy') || 0);
  $('#bk-days').value = String(days()); $('#bk-days').onchange = e => { localStorage.setItem('fb-bkdays', e.target.value); bkCheck(); };
  window.bkCheck = bkCheck;
  function bkCheck() {
    const n = days(), L = last(), el = $('#bkbanner'), has = [...docsById.values()].some(d => d.status === 'ok');
    $('#bk-last').textContent = L ? 'Última copia registrada: ' + new Date(L).toLocaleString('es-ES') : 'Aún no hay copia registrada en este equipo';
    if (!n || !has || (L && Date.now() - L < n * 864e5)) { el.hidden = true; return; }
    el.hidden = false; el.innerHTML = `⚠ ${L ? `Hace ${Math.floor((Date.now() - L) / 864e5)} día(s) que no haces una copia de seguridad.` : 'Todavía no has hecho ninguna copia de seguridad.'} <a href="#" id="bk-now">Ir a «Datos y copias»</a> · <a href="#" id="bk-snooze">recordar mañana</a>`;
  }
  document.addEventListener('click', e => { if (e.target.id === 'bk-now') { e.preventDefault(); goTab('datos'); } if (e.target.id === 'bk-snooze') { e.preventDefault(); localStorage.setItem('fb-lastcopy', String(Date.now() - (days() - 1) * 864e5)); bkCheck(); } });
  setTimeout(bkCheck, 2500); setInterval(bkCheck, 3600e3);
}
$('#hl-go').onclick = async () => {
  const ds = [...docsById.values()].filter(inProj), ok = ds.filter(d => d.status === 'ok'), ps = await DB.all('pages'), pm = new Map();
  for (const p of ps) { const a = pm.get(p.docId) || []; a.push(p); pm.set(p.docId, a); }
  const err = ds.filter(d => d.status === 'error'), vac = ok.filter(d => (pm.get(d.id) || []).every(p => (p.text || '').trim().length < 20)), low = ok.filter(d => (pm.get(d.id) || []).some(p => p.method === 'ocr' && p.conf != null && p.conf < LOW_CONF));
  const dups = dupDocs(), unrev = ok.filter(d => !d.parentId && !d.check?.rev), pen = ok.filter(d => d.check?.pen), trash = ds.filter(d => d.trashedAt), sup = ok.filter(d => d.superseded);
  const li = (a, n, txt, act) => `<tr><td><b>${n}</b></td><td>${a}</td><td class="m">${txt}</td><td>${act || ''}</td></tr>`, names = l => l.slice(0, 5).map(d => `<a href="#" data-detail="${d.id}" data-page="1">${esc(d.title || d.name)}</a>`).join(', ') + (l.length > 5 ? ` … (+${l.length - 5})` : '');
  $('#hl-out').innerHTML = `<table><tr><th></th><th>Aspecto</th><th>Detalle</th><th></th></tr>
    ${li('📄', ok.length, 'documentos indexados correctamente' + (ds.length - ok.length ? ` (${ds.length - ok.length} con otro estado)` : ''))}
    ${li(err.length ? '❌' : '✅', err.length, 'con error al leer. ' + names(err), err.length ? '<a href="#" data-go-tab="documentos">ver en Documentos</a>' : '')}
    ${li(vac.length ? '⚠' : '✅', vac.length, 'sin texto utilizable (¿escaneo sin OCR, vacío o protegido?). ' + names(vac))}
    ${li(low.length ? '⚠' : '✅', low.length, `con páginas de OCR de baja confianza (<${LOW_CONF} %). ` + names(low), low.length ? '<a href="#" data-quick="ocrd">informe</a>' : '')}
    ${li(dups.length ? '⚠' : '✅', dups.length, 'duplicados por contenido (mismo SHA-256)', dups.length ? '<a href="#" data-go-tab="documentos">revisar</a>' : '')}
    ${li(unrev.length ? '🕓' : '✅', unrev.length, 'sin revisar', unrev.length ? '<a href="#" data-quick="pend">informe</a>' : '')}
    ${li(pen.length ? '🕓' : '✅', pen.length, 'con comprobaciones pendientes', pen.length ? '<a href="#" data-quick="conf">informe</a>' : '')}
    ${li('ℹ', sup.length, 'versiones sustituidas por otra más reciente')}${li('🗑', trash.length, 'en la papelera')}
    ${li('📁', '', 'Ficheros movidos o modificados respecto a las carpetas enlazadas', '<a href="#" data-go-tab="datos">usar «Comprobar integridad»</a>')}</table>`;
};
document.addEventListener('click', e => { const a = e.target.closest('[data-quick],[data-go-tab]'); if (!a) return; e.preventDefault(); if (a.dataset.quick) makeReport(a.dataset.quick); else goTab(a.dataset.goTab); });

// ---- equipos: exportar y detectar inconsistencias ----
let incList = [];
$('#eq-inc').onclick = async () => { if (!eqMap.size) await eqRefresh(); incList = Eq.inconsistencies(eqMap, docsById); Eq.renderInconsistencies($('#eq-incout'), incList, docsById); await Extras.log('Búsqueda de inconsistencias', 'Equipos', `${incList.length} propuesta(s)`); };
async function addIncAsConflict(i) {
  const x = incList[i]; if (!x) return; const first = x.items[0], text = `${x.tag} · ${x.dim}: ` + x.items.map(it => `${it.raw} (${docsById.get(it.docId)?.title || docsById.get(it.docId)?.name}, parte ${it.pageNo})`).join(' ≠ ');
  const r = await panels.addReq({ docId: first.docId, pageNo: first.pageNo, text, status: 'conflicto', group: 'Inconsistencias entre documentos' });
  await panels.changed(); addMsg(r ? 'ok' : 'duplicado', r ? 'Añadido a requisitos con estado «conflicto».' : 'Esa inconsistencia ya está en requisitos.');
}
$('#eq-xlsx').onclick = async () => {
  if (!eqMap.size) await eqRefresh(); if (!eqMap.size) return addMsg('error', 'No hay etiquetas que exportar.');
  const nm = id => { const d = docsById.get(id); return d ? (d.title || d.name) : ''; }, rows = [...eqMap.values()].sort((a, b) => a.value.localeCompare(b.value));
  download(packXlsx([
    { name: 'Equipos y etiquetas', widths: [24, 10, 10, 60, 24, 60], rows: [['Etiqueta', 'Tipo', 'Apariciones', 'Documentos', 'Partes', 'Valores cercanos (orientativos)'],
      ...rows.map(r => { const vals = new Set(); r.occ.forEach(o => Eq.valuesNear(o.text, o.at).forEach(v => vals.add(v))); return [r.value, r.kind, String(r.occ.length), [...new Set(r.occ.map(o => nm(o.docId)))].join('; '), [...new Set(r.occ.map(o => o.pageNo))].join(', '), [...vals].slice(0, 20).join(' · ')]; })] },
    { name: 'Apariciones', widths: [24, 50, 8, 100], rows: [['Etiqueta', 'Documento', 'Parte', 'Contexto'], ...rows.flatMap(r => r.occ.slice(0, 200).map(o => [r.value, nm(o.docId), String(o.pageNo), o.text.slice(Math.max(0, o.at - 70), o.at + r.value.length + 70).replace(/\s+/g, ' ')]))] },
  ]), `feedback-equipos-${new Date().toISOString().slice(0, 10)}.xlsx`); Extras.log('Lista de equipos exportada', '.xlsx', `${rows.length} etiquetas`);
};
// ---- evidencias de requisitos y cumplimiento ----
const VERD = { cumple: ['✔ cumple', '#15803d'], no: ['✖ no cumple', '#b42318'], dudoso: ['? dudoso', '#b45309'] };
const complianceOf = r => { const e = r.ev || []; return !e.length ? 'sin evidencia' : e.some(x => x.v === 'no') ? 'no cumple' : e.some(x => x.v === 'dudoso') ? 'dudoso' : 'cumple'; };
function evForm(d, pg) {
  const reqs = panels.reqsInProj(); if (!reqs.length) return '';
  return `<div class="row" style="margin-top:6px"><span class="m"><b>Evidencia de requisito:</b></span><select id="ev-req" style="max-width:300px">${reqs.map(r => `<option value="${r.id}">#${r.id} ${esc(r.text.slice(0, 60))}</option>`).join('')}</select><select id="ev-v"><option value="cumple">cumple</option><option value="no">no cumple</option><option value="dudoso">dudoso</option></select><input id="ev-note" placeholder="nota (opcional)" style="width:170px"><button class="sec" id="ev-add" data-doc="${d.id}" data-page="${pg.pageNo}">Vincular esta página</button></div>`;
}
document.addEventListener('click', async e => {
  const b = e.target.closest('#ev-add'); if (!b) return; if (DB.readonly) return addMsg('error', 'Modo solo lectura activo.');
  const r = Extras.d.reqs.find(x => x.id === +$('#ev-req').value); if (!r) return; r.ev ||= [];
  const docId = +b.dataset.doc, pageNo = +b.dataset.page, v = $('#ev-v').value, note = $('#ev-note').value.trim(), old = r.ev.find(x => x.docId === docId && x.pageNo === pageNo);
  if (old) Object.assign(old, { v, note, at: new Date().toISOString(), by: Extras.user() }); else r.ev.push({ docId, pageNo, v, note, at: new Date().toISOString(), by: Extras.user() });
  await Extras.save(); await Extras.log('Evidencia vinculada', docsById.get(docId)?.name || '', `requisito #${r.id}: ${VERD[v][0]}`); addMsg('ok', `Evidencia vinculada al requisito #${r.id} (${VERD[v][0]}). Estado actual: ${complianceOf(r)}.`);
  if (!$('#mx').innerHTML.includes('empty') && mxRows.length) renderMatrix().catch(() => {});
});
async function delEvidence(key) {
  const [rid, i] = key.split(':').map(Number), r = Extras.d.reqs.find(x => x.id === rid); if (!r?.ev?.[i]) return; r.ev.splice(i, 1); await Extras.save(); await Extras.log('Evidencia desvinculada', `requisito #${rid}`); renderMatrix().catch(() => {});
}

// ---- duplicados y versiones ----
$('#dup-go').onclick = async () => {
  setStatus('Buscando documentos parecidos…', 'info');
  const pairs = await Dup.findSimilar(docsById, inProj, +$('#dup-min').value, (n, t) => setStatus(`Comparando documentos (${n}/${t})…`, 'info'));
  Dup.renderSimilar($('#dup-out'), pairs, docsById, revGroups([...docsById.values()].filter(inProj))); setStatus('', 'info'); await Extras.log('Búsqueda de duplicados', 'Documentos', `${pairs.length} pareja(s)`);
};
// ---- cobertura de requisitos ----
function coverage() {
  const withDesc = $('#cov-desc').checked, reqs = panels.reqsInProj().filter(r => withDesc || r.status !== 'descartado');
  const C = ['cumple', 'dudoso', 'no cumple', 'sin evidencia'], zero = () => ({ cumple: 0, dudoso: 0, 'no cumple': 0, 'sin evidencia': 0, total: 0 });
  const byG = new Map(), byD = new Map(), tot = zero();
  for (const r of reqs) { const c = complianceOf(r), g = r.group || '(sin concepto)', d = docsById.get(r.docId), dn = d ? (d.title || d.name) : '(documento eliminado)';
    for (const [m, k] of [[byG, g], [byD, dn], [null, null]]) { const o = m ? (m.get(k) || m.set(k, zero()).get(k)) : tot; o[c]++; o.total++; } }
  return { reqs, C, byG, byD, tot };
}
const pct = (n, t) => t ? Math.round(100 * n / t) + ' %' : '—';
$('#cov-go').onclick = () => {
  const { reqs, C, byG, byD, tot } = coverage(); if (!reqs.length) return $('#cov-out').innerHTML = '<div class="empty">No hay requisitos en el proyecto.</div>';
  const tbl = (m, h) => `<table><tr><th>${h}</th><th>Total</th>${C.map(c => `<th>${c}</th>`).join('')}<th>% cumple</th></tr>${[...m].sort((a, b) => b[1].total - a[1].total).map(([k, o]) => `<tr><td>${esc(k)}</td><td>${o.total}</td>${C.map(c => `<td>${o[c]}</td>`).join('')}<td>${pct(o.cumple, o.total)}</td></tr>`).join('')}</table>`;
  $('#cov-out').innerHTML = `<p><b>${tot.total}</b> requisitos · ${C.map(c => `${c}: <b>${tot[c]}</b> (${pct(tot[c], tot.total)})`).join(' · ')}</p><h3>Por concepto</h3>${tbl(byG, 'Concepto')}<h3>Por documento de origen</h3>${tbl(byD, 'Documento')}`;
};
$('#cov-xlsx').onclick = () => {
  const { reqs, C, byG, byD, tot } = coverage(); if (!reqs.length) return addMsg('error', 'No hay requisitos que exportar.');
  const sheet = (m, h) => [[h, 'Total', ...C, '% cumple'], ...[...m].sort((a, b) => b[1].total - a[1].total).map(([k, o]) => [k, String(o.total), ...C.map(c => String(o[c])), pct(o.cumple, o.total)])];
  download(packXlsx([
    { name: 'Resumen', widths: [30, 10, 10, 10, 12, 14, 10], rows: [['Indicador', 'Valor'], ['Requisitos', String(tot.total)], ...C.map(c => [c, `${tot[c]} (${pct(tot[c], tot.total)})`])] },
    { name: 'Por concepto', widths: [40, 8, 10, 10, 12, 14, 10], rows: sheet(byG, 'Concepto') },
    { name: 'Por documento', widths: [50, 8, 10, 10, 12, 14, 10], rows: sheet(byD, 'Documento') },
    { name: 'Detalle', widths: [6, 80, 30, 8, 14, 14, 60], rows: [['#', 'Requisito', 'Documento', 'Pág.', 'Estado', 'Cumplimiento', 'Evidencias'], ...reqs.map(r => { const d = docsById.get(r.docId); return [String(r.id), r.text, d ? (d.title || d.name) : '', String(r.pageNo), r.status, complianceOf(r), (r.ev || []).map(x => `${VERD[x.v][0]} · ${docsById.get(x.docId)?.name || ''} p.${x.pageNo}${x.note ? ' · ' + x.note : ''}`).join('; ')]; })] },
  ]), `feedback-cobertura-requisitos-${new Date().toISOString().slice(0, 10)}.xlsx`); Extras.log('Informe de cobertura exportado', '.xlsx', `${tot.total} requisitos`);
};

// ---- índice maestro (cajetín/portada) ----
const metaEff = d => { const m = { ...(d.meta || {}) }; for (const [k, v] of Object.entries(d.metaMan || {})) if (v) m[k] = v; return m; };
async function ensureMeta(d, force) { if (d.meta && !force) return false; d.meta = Cj.metaOf(d, await DB.byIndex('pages', 'docId', d.id)); await DB.put('docs', d); return true; }
function idxRows() {
  const q = normTerm($('#idx-q').value), vig = $('#idx-vig').checked, reqs = panels.reqsInProj();
  return [...docsById.values()].filter(d => d.status === 'ok' && inProj(d) && !d.parentId && (!vig || !d.superseded)).map(d => {
    const m = metaEff(d), rs = reqs.filter(r => r.docId === d.id), par = d.parentId ? docsById.get(d.parentId) : null;
    return { d, m, num: m.num || '', numFile: !m.num && m.numFile ? m.numFile : '', reqs: rs.length, abiertos: rs.filter(r => r.status === 'pendiente' || r.status === 'conflicto').length, evid: reqs.reduce((n, r) => n + (r.ev || []).filter(e => e.docId === d.id).length, 0), origen: par ? 'correo: ' + (par.subject || '') : d.path || (d.source === 'carpeta' ? 'carpeta' : 'subido a mano') };
  }).filter(r => !q || normTerm([r.num, r.numFile, r.m.titulo, r.m.estado, r.m.rev, r.d.name].join(' ')).includes(q)).sort((a, b) => (a.num || a.numFile || '~' + a.d.name).localeCompare(b.num || b.numFile || '~' + b.d.name));
}
async function idxRender(calc, force) {
  if (calc) { const ds = [...docsById.values()].filter(d => d.status === 'ok' && inProj(d) && !d.parentId); let n = 0; for (const d of ds) { if (await ensureMeta(d, force)) n++; if (n && n % 25 === 0) setStatus(`Leyendo cajetines (${n})…`, 'info'); } setStatus('', ''); if (n) await afterChange(); }
  const rows = idxRows(), cell = (r, k, v, extra = '') => `<td data-medit="${r.d.id}:${k}" title="Pulsa para corregir" style="cursor:pointer${r.d.metaMan?.[k] ? ';background:#fff8d6' : ''}">${v ? esc(v) : '<span class="m">—</span>'}${extra}</td>`;
  $('#idx-out').innerHTML = rows.length ? `<div class="m">${rows.length} documento(s). Fondo amarillo = corregido por ti.</div><table><tr><th>Nº documento</th><th>Título</th><th>Rev.</th><th>Fecha</th><th>Estado</th><th>Tipo</th><th>Requisitos (abiertos/total)</th><th>Evid.</th><th>Vigente</th><th>Fichero</th></tr>${rows.map(r => `<tr>${cell(r, 'num', r.num, r.numFile ? `<span class="m" title="Tomado del nombre del fichero"><i>${esc(r.numFile)}</i></span>` : '')}${cell(r, 'titulo', r.m.titulo)}${cell(r, 'rev', r.m.rev)}${cell(r, 'fecha', r.m.fecha)}${cell(r, 'estado', r.m.estado)}<td>${esc(r.d.kind)}</td><td>${r.abiertos}/${r.reqs}</td><td>${r.evid}</td><td>${r.d.superseded ? 'sustituido' : 'sí'}</td><td><a href="#" data-open="${r.d.id}" data-page="1">${esc(r.d.name)}</a></td></tr>`).join('')}</table>` : '<div class="empty">Pulsa «Calcular / actualizar» para leer las portadas.</div>';
}
$('#idx-go').onclick = () => idxRender(true, false);
$('#idx-re').onclick = () => idxRender(true, true);
$('#idx-q').oninput = $('#idx-vig').onchange = () => idxRender(false);
async function editIdxMeta(key) {
  const [id, f] = [+key.split(':')[0], key.split(':')[1]], d = docsById.get(id); if (!d) return; if (DB.readonly) return addMsg('error', 'Modo solo lectura activo.');
  const lab = { num: 'Nº de documento', titulo: 'Título', rev: 'Revisión', fecha: 'Fecha (AAAA-MM-DD)', estado: 'Estado' }[f], cur = metaEff(d)[f] || '';
  const v = prompt(`${lab} de «${d.title || d.name}» (vacío = volver al valor leído automáticamente):`, cur); if (v === null) return;
  d.metaMan = { ...(d.metaMan || {}) }; if (v.trim()) d.metaMan[f] = v.trim(); else delete d.metaMan[f];
  await DB.put('docs', d); await Extras.log('Metadato corregido', d.name, `${f}: ${v.trim() || '(auto)'}`); await afterChange(); idxRender(false);
}
$('#idx-xlsx').onclick = async () => {
  await idxRender(true, false); const rows = idxRows(); if (!rows.length) return addMsg('error', 'No hay documentos que exportar.');
  download(packXlsx([{ name: 'Índice maestro', widths: [26, 60, 8, 12, 20, 12, 12, 10, 40, 10, 10, 10, 12, 44, 16], rows: [['Nº documento', 'Título', 'Rev.', 'Fecha', 'Estado', 'Tipo', 'Formato', 'Partes', 'Origen', 'Requisitos', 'Abiertos', 'Evidencias', 'Vigente', 'Fichero', 'Proyecto'],
    ...rows.map(r => [r.num || (r.numFile ? r.numFile + ' (del nombre)' : ''), r.m.titulo || '', r.m.rev || '', r.m.fecha || '', r.m.estado || '', r.d.kind, extOf(r.d.name), String(r.d.pages || ''), r.origen, String(r.reqs), String(r.abiertos), String(r.evid), r.d.superseded ? 'sustituido' : 'sí', r.d.name, r.d.project || 'General'])] }]), `feedback-indice-maestro-${new Date().toISOString().slice(0, 10)}.xlsx`);
  Extras.log('Índice maestro exportado', '.xlsx', `${rows.length} documentos`);
};
// ---- tablas de PDF a Excel ----
async function tablesToXlsx(key) {
  const [id, pn] = key.split(':').map(Number), d = docsById.get(id); if (!d) return;
  try {
    const f = await getFileOfDoc(d); setStatus('Buscando tablas…', 'info');
    const pdf = await openPdfDoc(await f.arrayBuffer()).promise, tb = await docTables(pdf, pn || 0); setStatus('', '');
    if (!tb.length) return addMsg('error', 'No se han detectado tablas con texto' + (pn ? ' en esta página.' : ' en este documento.') + ' Si el PDF es un escaneado, el texto viene de OCR y no se pueden reconstruir las columnas.');
    const nm = d.title || d.name;
    download(packXlsx([{ name: 'Origen', widths: [30, 80], rows: [['Documento', nm], ['Fichero', d.name], ['Tablas', String(tb.length)], ['Aviso', 'Tablas reconstruidas por posición del texto; revisa columnas y celdas combinadas contra el original.'], ...tb.map((t, i) => [`Hoja p${t.pageNo}-t${i + 1}`, `página ${t.pageNo}, ${t.rows.length} filas × ${t.rows[0].length} columnas`])] },
      ...tb.slice(0, 60).map((t, i) => ({ name: `p${t.pageNo}-t${i + 1}`, widths: t.rows[0].map(() => 22), rows: t.rows }))]), `feedback-tablas-${d.name.replace(/\.[^.]+$/, '').slice(0, 40)}${pn ? '-p' + pn : ''}.xlsx`);
    await Extras.log('Tablas extraídas', d.name, `${tb.length} tabla(s)`); addMsg('ok', `${tb.length} tabla(s) extraída(s) a Excel. Revísalas contra el original.`);
  } catch (e) { setStatus('', ''); addMsg('error', 'No se pudieron extraer las tablas: ' + (e.message || e)); }
}
// ---- mapa de relaciones ----
$('#mp-go').onclick = async () => {
  if (!eqMap.size) await eqRefresh(); const q = $('#mp-q').value, g = Mp.buildGraph({ docsById, eqMap, reqs: panels.reqsInProj(), q });
  Mp.renderGraph($('#mp-out'), g); if (q.trim() && !g.nodesFound) $('#mp-out').insertAdjacentHTML('afterbegin', `<div class="msg error">No encuentro «${esc(q)}» como etiqueta de equipo ni como documento; se muestra la visión general.</div>`);
};
$('#mp-q').onkeydown = e => { if (e.key === 'Enter') $('#mp-go').click(); };
// ---- agenda de requisitos y cambios registrados (Inicio). La marca de «última visita» la gestiona flow.js ----
function renderNews() {
  const el = $('#newscard'); if (!el) return; const lv = +(localStorage.getItem('fb-lastvisit') || 0), today = new Date().toISOString().slice(0, 10), in14 = new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10);
  const au = lv ? (Extras.d.audit || []).filter(a => Date.parse(a.at) > lv) : [], reqs = panels?.reqsInProj ? panels.reqsInProj() : [], open = r => r.status === 'pendiente' || r.status === 'conflicto';
  const venc = reqs.filter(r => open(r) && r.due && r.due < today), prox = reqs.filter(r => open(r) && r.due && r.due >= today && r.due <= in14), conf = reqs.filter(r => r.status === 'conflicto' && !venc.includes(r) && !prox.includes(r));
  const rl = (l, t) => l.length ? `<div><b>${t} (${l.length})</b><ul style="margin:2px 0 6px 18px">${l.slice(0, 8).map(r => `<li><a href="#" data-detail="${r.docId}" data-page="${r.pageNo}">#${r.id}</a> ${esc(r.text.slice(0, 80))} <span class="m">${r.due ? 'vence ' + r.due : ''}${r.owner ? ' · ' + esc(r.owner) : ''}</span></li>`).join('')}</ul></div>` : '';
  const acts = {}; au.forEach(a => acts[a.action] = (acts[a.action] || 0) + 1);
  el.innerHTML = `<h2 style="margin-top:0">Agenda de requisitos y cambios</h2>
  ${rl(venc, '⚠ Requisitos vencidos')}${rl(prox, 'Vencen en 14 días')}${rl(conf, 'En conflicto')}${!venc.length && !prox.length && !conf.length ? '<div class="m">Sin requisitos vencidos, próximos a vencer ni en conflicto.</div>' : ''}
  <div style="margin-top:6px"><b>Cambios registrados desde tu última visita (${au.length})</b> <span class="m">${Object.entries(acts).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, n]) => esc(k) + ' ×' + n).join(' · ') || (lv ? 'ninguno' : 'primera visita')}</span> · <a href="#" data-goto="requisitos">Ir a Requisitos</a></div>`;
}

// ---- «Preguntar dónde guardar» (Datos y copias) ----
{ const cb = $('#saveas'); if (cb) { cb.checked = askWhereToSave(); cb.onchange = () => { try { localStorage.setItem('fb-saveas', cb.checked ? '1' : '0'); } catch { /* sin almacenamiento */ } }; } }

// ---- unidad completa: arrastrar unidad / varias carpetas y generador del comando por lotes ----
{
  const dz = $('#drv-drop');
  ['dragenter', 'dragover'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => dz.addEventListener(ev, e => { e.preventDefault(); dz.classList.remove('over'); }));
  dz.addEventListener('drop', async e => {
    const items = [...(e.dataTransfer.items || [])].filter(i => i.kind === 'file');
    const hs = items.map(i => i.getAsFileSystemHandle ? i.getAsFileSystemHandle() : Promise.resolve(null)), ents = items.map(i => i.webkitGetAsEntry?.()).filter(Boolean);   // todo dentro del evento
    try {
      const handles = (await Promise.all(hs)).filter(h => h && h.kind === 'directory');
      if (handles.length) {
        for (const h of handles) await addRoot(h);
        addMsg('ok', `Añadidas ${handles.length} carpeta(s) o unidad(es): ${handles.map(h => '<b>' + esc(h.name || 'unidad') + '</b>').join(', ')}. Se indexan ahora; puede tardar según el tamaño.`);
        return void await scan();
      }
      if (ents.some(x => x.isDirectory)) { addMsg('duplicado', 'Este navegador no entrega acceso a carpetas arrastradas como carpetas seguidas; se importan una vez (sin vigilar cambios).'); return void await importDropped(ents); }
      addMsg('error', 'Arrastra una unidad o carpetas, no archivos sueltos (para archivos usa la zona de «Importar»).');
    } catch (err) { addMsg('error', pickerErr(err)); }
  });
  const cmd = () => {
    const q = s => '"' + String(s).replace(/"/g, '') + '"', v = id => $('#' + id).value.trim(), opt = [];
    if ($('#drv-sim').checked) opt.push('--simular'); if (v('drv-exc')) opt.push('--excluir=' + v('drv-exc').replace(/\s+/g, '')); if (v('drv-tipos')) opt.push('--tipos=' + v('drv-tipos').replace(/\s+/g, ''));
    if (Number(v('drv-mb')) && Number(v('drv-mb')) !== 400) opt.push('--max-mb=' + Number(v('drv-mb')));
    const src = v('drv-src') || 'D:\\'; let s = src.replace(/\\+$/, ''); if (/^[A-Za-z]:$/.test(s)) s += '\\.';
    const key = v('drv-key') || 'CONTRASEÑA';
    $('#drv-cmd').textContent = `cli\\indexar-lote.bat ${q(s)} ${q(v('drv-out') || 'indice.fbp')} ${key} ${opt.join(' ')}`.trim() + (/[&|<>^%"\s]/.test(key) ? '\n⚠ La contraseña no puede llevar espacios ni & | < > ^ % " en este comando: elige otra.' : '');
  };
  for (const id of ['drv-src', 'drv-out', 'drv-key', 'drv-sim', 'drv-exc', 'drv-tipos', 'drv-mb']) $('#' + id).addEventListener('input', cmd); cmd();
  $('#drv-copy').onclick = async () => { try { await navigator.clipboard.writeText($('#drv-cmd').textContent); addMsg('ok', 'Comando copiado.'); } catch { addMsg('error', 'No se pudo copiar automáticamente: selecciona el texto del comando y cópialo a mano.'); } };
}
