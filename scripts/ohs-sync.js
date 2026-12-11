#!/usr/bin/env node
/* ---------- OHS records sync ----------
   Run on a schedule ON THE DEDICATED SERVER (Windows Task Scheduler — see
   README), not in GitHub Actions and not in a browser. Pulls new
   submissions from every site using the Supabase service_role key
   (bypasses RLS — safe here because this only ever runs on that one
   trusted machine, never shipped anywhere else) and writes one PDF per
   submission into a local folder, organized:

     <baseFolder>/<Form Type>/<Date>/<Contractor or Subcontractor Name>/<Worker>/<time_id>.pdf

   so each day's records are already filed away by the time you check, and
   OHS can be handed a specific record fast during a site visit. The site
   name is in the filename itself rather than its own folder level, to
   keep the structure to exactly these four levels.

   The company folder is named EXACTLY as typed at sign-in (just cleaned
   of characters Windows can't use in a folder name) — no automatic
   matching or merging happens. If the same company ends up spelled two
   different ways and gets split into two folders, that's a plain manual
   fix: drag one folder into the other in Explorer. Nothing to configure,
   nothing for workers to do differently.

   Setup (once, on the server):
     1. npm install        (installs pdfkit — the only dependency)
     2. Copy ohs-sync.config.example.json to ohs-sync.config.json next to
        this script, and fill in serviceRoleKey (Supabase dashboard ->
        Project Settings -> API -> service_role secret) and baseFolder
        (the full local path to the OHS records folder, e.g.
        "C:\\OHS Records"). ohs-sync.config.json is gitignored — it holds
        a secret and never belongs in the repo.
     3. Windows Task Scheduler -> Create Task -> Trigger: every 15
        minutes -> Action: "node" with argument
        "C:\\path\\to\\site-signin\\scripts\\ohs-sync.js", "Start in"
        set to that same folder.

   Safe to run repeatedly: filenames are derived from the submission's own
   id, so a re-run overwrites the same file rather than creating
   duplicates, and ohs-sync-state.json (also gitignored, auto-created)
   tracks the last synced timestamp so each run only processes what's new.
*/

const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');

const SUPABASE_URL = 'https://iafzmkwahiusfdxodgdi.supabase.co';
const SCRIPT_DIR = __dirname;
const CONFIG_PATH = path.join(SCRIPT_DIR, 'ohs-sync.config.json');
const STATE_PATH = path.join(SCRIPT_DIR, 'ohs-sync-state.json');
const BATCH_SIZE = 200;
// How far back to look on the very first run (no state file yet) — 60
// days by default, so a fresh install doesn't try to regenerate years of
// history in one go. Change via firstRunLookbackDays in the config file.
const DEFAULT_FIRST_RUN_LOOKBACK_DAYS = 60;

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.error(`Missing config file: ${CONFIG_PATH}`);
    console.error('Copy ohs-sync.config.example.json to ohs-sync.config.json and fill it in — see the comment at the top of this script.');
    process.exit(1);
  }
  const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  for (const key of ['serviceRoleKey', 'baseFolder']) {
    if (!config[key]) { console.error(`ohs-sync.config.json is missing "${key}"`); process.exit(1); }
  }
  return config;
}

function loadState() {
  if (!fs.existsSync(STATE_PATH)) return { lastSyncedAt: null };
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf8')); }
  catch (e) { return { lastSyncedAt: null }; }
}
function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function authHeaders(serviceRoleKey) {
  return { apikey: serviceRoleKey, Authorization: `Bearer ${serviceRoleKey}` };
}

async function fetchJson(url, serviceRoleKey) {
  const res = await fetch(url, { headers: authHeaders(serviceRoleKey) });
  if (!res.ok) throw new Error(`${url} failed (${res.status}): ${await res.text()}`);
  return res.json();
}

async function fetchNewSubmissions(sinceIso, serviceRoleKey) {
  const url = `${SUPABASE_URL}/rest/v1/submissions?created_at=gt.${encodeURIComponent(sinceIso)}` +
    `&order=created_at.asc&limit=${BATCH_SIZE}&select=*,sites(name),forms(name,slug)`;
  return fetchJson(url, serviceRoleKey);
}

const formVersionCache = new Map();
async function getFormDefinition(formId, version, serviceRoleKey) {
  const cacheKey = `${formId}:${version}`;
  if (formVersionCache.has(cacheKey)) return formVersionCache.get(cacheKey);
  const rows = await fetchJson(
    `${SUPABASE_URL}/rest/v1/form_versions?form_id=eq.${formId}&version=eq.${version}&select=definition`,
    serviceRoleKey
  );
  const def = rows[0] ? rows[0].definition : null;
  formVersionCache.set(cacheKey, def);
  return def;
}

async function fetchFileBuffer(storagePath, serviceRoleKey) {
  const res = await fetch(`${SUPABASE_URL}/storage/v1/object/authenticated/site-submissions/${storagePath}`, {
    headers: authHeaders(serviceRoleKey)
  });
  if (!res.ok) throw new Error(`file fetch failed (${res.status})`);
  return Buffer.from(await res.arrayBuffer());
}

// Windows forbids < > : " / \ | ? * in path segments, plus trailing dots/spaces.
function sanitizeSegment(s, fallback) {
  const cleaned = String(s || '').replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  return cleaned || fallback;
}

function buildFilePath(baseFolder, submission) {
  const date = new Date(submission.created_at);
  const day = date.toISOString().slice(0, 10);
  const formName = sanitizeSegment(submission.forms && submission.forms.name, 'Unknown Form');
  const company = sanitizeSegment(submission.submitter_company, 'Unknown Company');
  const worker = sanitizeSegment(submission.submitter_name, 'Unknown Worker');
  const siteName = sanitizeSegment(submission.sites && submission.sites.name, 'Unknown Site');
  const time = date.toISOString().slice(11, 19).replace(/:/g, '-');
  const shortId = submission.id.slice(0, 8);
  const filename = `${siteName}_${time}_${shortId}.pdf`;
  return path.join(baseFolder, formName, day, company, worker, filename);
}

async function buildPdfBuffer(submission, formDefinition, serviceRoleKey) {
  const doc = new PDFDocument({ margin: 40, size: 'letter' });
  const chunks = [];
  doc.on('data', c => chunks.push(c));
  const done = new Promise(resolve => doc.on('end', () => resolve(Buffer.concat(chunks))));
  // PDF uploads (e.g. a subtrade's own FLHA, attached instead of filling ours in) can't be
  // drawn as an image by pdfkit, so those are saved as sibling files next to the main PDF
  // instead of being embedded.
  const attachments = []; // { suffix, buffer }

  const siteName = (submission.sites && submission.sites.name) || 'Unknown site';
  const formName = (submission.forms && submission.forms.name) || 'Unknown form';

  doc.fontSize(16).font('Helvetica-Bold').text(`${submission.submitter_name || 'Unknown'}${submission.submitter_company ? ' — ' + submission.submitter_company : ''}`);
  doc.fontSize(10).font('Helvetica').fillColor('#5C7778')
    .text(`${formName} · ${siteName} · ${new Date(submission.created_at).toLocaleString('en-US')} · status: ${submission.status}`);
  doc.fillColor('#000000');
  if (submission.blocked_reason) {
    doc.moveDown(0.3).fontSize(10).fillColor('#C1440E').text(submission.blocked_reason).fillColor('#000000');
  }
  doc.moveDown(0.6);

  async function renderFileField(field, val) {
    doc.fontSize(9).font('Helvetica-Bold').text(field.label);
    const looksLikePath = typeof val === 'string' && val.includes('/');
    if (!looksLikePath) {
      doc.fontSize(9).font('Helvetica-Oblique').text(String(val));
      doc.moveDown(0.4);
      return;
    }
    try {
      const buf = await fetchFileBuffer(val, serviceRoleKey);
      if (buf.slice(0, 4).toString('latin1') === '%PDF') {
        const suffix = sanitizeSegment(field.label, field.id);
        attachments.push({ suffix, buffer: buf });
        doc.fontSize(9).font('Helvetica-Oblique').fillColor('#5C7778')
          .text(`Attached PDF saved alongside this record as "..._${suffix}.pdf"`).fillColor('#000000');
      } else {
        if (doc.y > doc.page.height - 200) doc.addPage();
        doc.image(buf, { fit: [220, 160] });
      }
    } catch (e) {
      doc.fontSize(9).font('Helvetica').fillColor('#5C7778').text(`[could not load file: ${val}]`).fillColor('#000000');
    }
    doc.moveDown(0.4);
  }

  async function renderField(field, val) {
    if (val === undefined || val === null || val === '') return;
    if (field.type === 'signature' || field.type === 'photo' || field.type === 'file') {
      await renderFileField(field, val);
    } else {
      const display = Array.isArray(val) ? val.join(', ') : String(val);
      doc.fontSize(9).font('Helvetica-Bold').text(field.label, { continued: true }).font('Helvetica').text(`: ${display}`);
    }
    if (doc.y > doc.page.height - 80) doc.addPage();
  }

  const fields = formDefinition ? formDefinition.fields : [];
  for (const field of fields) {
    const val = submission.answers ? submission.answers[field.id] : undefined;
    if (val === undefined) continue;

    if (field.type === 'repeatable_group') {
      doc.fontSize(9).font('Helvetica-Bold').text(field.label);
      const rows = Array.isArray(val) ? val : [];
      if (!rows.length) {
        doc.fontSize(9).font('Helvetica-Oblique').fillColor('#5C7778').text('(none)').fillColor('#000000');
      }
      for (let i = 0; i < rows.length; i++) {
        doc.moveDown(0.15).fontSize(9).font('Helvetica-Bold').fillColor('#5C7778').text(`${field.label} — row ${i + 1}`).fillColor('#000000');
        for (const subField of (field.fields || [])) {
          await renderField(subField, rows[i] ? rows[i][subField.id] : undefined);
        }
        if (doc.y > doc.page.height - 100) doc.addPage();
      }
      doc.moveDown(0.3);
      continue;
    }

    await renderField(field, val);
  }

  if (submission.countersigned_by) {
    doc.moveDown(0.6).fontSize(9).font('Helvetica').fillColor('#5C7778')
      .text(`Countersigned by ${submission.countersigned_by} on ${new Date(submission.countersigned_at).toLocaleDateString('en-US')}`)
      .fillColor('#000000');
  }

  doc.end();
  const buffer = await done;
  return { buffer, attachments };
}

async function main() {
  const config = loadConfig();
  const state = loadState();
  const sinceIso = state.lastSyncedAt || new Date(Date.now() - (config.firstRunLookbackDays || DEFAULT_FIRST_RUN_LOOKBACK_DAYS) * 86400000).toISOString();

  let totalWritten = 0;
  let cursor = sinceIso;
  // Loop in case there are more than BATCH_SIZE new submissions since last run.
  for (;;) {
    const submissions = await fetchNewSubmissions(cursor, config.serviceRoleKey);
    if (!submissions.length) break;

    for (const submission of submissions) {
      try {
        const formDefinition = await getFormDefinition(submission.form_id, submission.form_version, config.serviceRoleKey);
        const { buffer: pdfBuffer, attachments } = await buildPdfBuffer(submission, formDefinition, config.serviceRoleKey);
        const filePath = buildFilePath(config.baseFolder, submission);
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, pdfBuffer);
        for (const att of attachments) {
          fs.writeFileSync(filePath.replace(/\.pdf$/, `_${att.suffix}.pdf`), att.buffer);
        }
        totalWritten++;
        cursor = submission.created_at;
        saveState({ lastSyncedAt: cursor });
      } catch (e) {
        console.error(`Failed on submission ${submission.id}: ${e.message}`);
        // Leave state at the last successful one so this submission is retried next run.
      }
    }

    if (submissions.length < BATCH_SIZE) break;
  }

  console.log(`OHS sync done. Wrote ${totalWritten} PDF(s). Last synced: ${cursor}`);
}

if (require.main === module) {
  main().catch(e => {
    console.error('OHS sync failed:', e.message);
    process.exit(1);
  });
}

module.exports = { buildPdfBuffer, buildFilePath, sanitizeSegment };
