#!/usr/bin/env node
/**
 * Rapport mensuel client — générateur portable (tous les sites Cap Horn).
 *
 * Produit un BROUILLON HTML par client : nombre de demandes de contact
 * (clics « Appeler » + formulaires) et évolution Google du mois, plus le
 * « topo SEO » du mois. Rien n'est envoyé au client automatiquement : le
 * brouillon est écrit dans `rapports/` pour que tu le relises et l'envoies.
 *
 * Données : mêmes accès que gsc-report.mjs / ga4-report.mjs (compte de service).
 *   - GA4 : conversions phone_call + contact_form.
 *   - Umami (si `umamiWebsiteId` dans le registre) : visiteurs de France sans cookie
 *     (les robots des datacenters étrangers sont écartés), provenance, pages vues,
 *     quand la collecte (démarrée le 29/09/2026) couvre tout le mois. Clé d'API
 *     en lecture : UMAMI_API_KEY ou ~/.umami-token. Sans clé : bloc omis.
 *   - GSC : clics + impressions du mois vs mois précédent.
 * Texte du mois : lu depuis `rapports/<AAAA-MM>-seo-<client>.md` (rédigé par
 *   Claude depuis la loop SEO hebdo) : « > » le verdict, « - » ce qu'on a fait
 *   (3 puces), « ! » ce qu'on attend du client (2 au plus), « # » notes internes.
 *   Le script signale ce qui manque ou dépasse 30 mots.
 *
 * Usage :
 *   node scripts/rapport-mensuel.mjs                 # tous les clients, mois écoulé
 *   node scripts/rapport-mensuel.mjs --client rplb   # un seul client
 *   node scripts/rapport-mensuel.mjs --month 2026-06 # un mois précis
 */
import { google } from 'googleapis'
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const KEY = process.env.GOOGLE_SERVICE_ACCOUNT_KEY_PATH || join(ROOT, 'google-service-account-key.json')

// --- args -----------------------------------------------------------------
const args = process.argv.slice(2)
const arg = (name) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : undefined
}

// --- fenêtres mensuelles --------------------------------------------------
const iso = (d) => d.toISOString().slice(0, 10)
// Mois cible = mois écoulé par défaut (ex. lancé début juillet → juin).
function monthWindows(monthArg) {
  let y, m // m = index 0-11
  if (monthArg) {
    const [yy, mm] = monthArg.split('-').map(Number)
    y = yy; m = mm - 1
  } else {
    const now = new Date()
    y = now.getUTCFullYear(); m = now.getUTCMonth() - 1
    if (m < 0) { m = 11; y -= 1 }
  }
  const start = new Date(Date.UTC(y, m, 1))
  const end = new Date(Date.UTC(y, m + 1, 0)) // dernier jour du mois
  const prevStart = new Date(Date.UTC(y, m - 1, 1))
  const prevEnd = new Date(Date.UTC(y, m, 0))
  const label = new Intl.DateTimeFormat('fr-FR', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(start)
  const slug = `${y}-${String(m + 1).padStart(2, '0')}`
  return { start, end, prevStart, prevEnd, label, slug }
}

// --- clients Google -------------------------------------------------------
const auth = new google.auth.GoogleAuth({
  keyFile: KEY,
  scopes: [
    'https://www.googleapis.com/auth/analytics.readonly',
    'https://www.googleapis.com/auth/webmasters.readonly',
  ],
})
const ga = google.analyticsdata({ version: 'v1beta', auth })
const sc = google.searchconsole({ version: 'v1', auth })

async function ga4Conversions(propertyId, start, end) {
  const res = await ga.properties.runReport({
    property: `properties/${propertyId}`,
    requestBody: {
      dateRanges: [{ startDate: iso(start), endDate: iso(end) }],
      dimensions: [{ name: 'eventName' }],
      metrics: [{ name: 'eventCount' }],
      dimensionFilter: {
        filter: { fieldName: 'eventName', inListFilter: { values: ['phone_call', 'contact_form'] } },
      },
    },
  })
  const out = { phone_call: 0, contact_form: 0 }
  for (const r of res.data.rows || []) {
    out[r.dimensionValues[0].value] = Number(r.metricValues[0].value) || 0
  }
  return out
}

async function gscTotals(siteUrl, start, end) {
  const res = await sc.searchanalytics.query({
    siteUrl,
    requestBody: { startDate: iso(start), endDate: iso(end), dimensions: [], rowLimit: 1 },
  })
  const row = (res.data.rows || [])[0]
  return { clicks: Math.round(row?.clicks || 0), impressions: Math.round(row?.impressions || 0) }
}

// --- Umami (audience réelle, sans cookie) -----------------------------------
const UMAMI_URL = process.env.UMAMI_URL || 'https://umami.srv1147872.hstgr.cloud'
const UMAMI_DEBUT = new Date(Date.UTC(2026, 8, 29)) // mise en place sur le parc
function umamiKey() {
  if (process.env.UMAMI_API_KEY) return process.env.UMAMI_API_KEY
  const f = join(homedir(), '.umami-token')
  return existsSync(f) ? readFileSync(f, 'utf8').trim() : null
}

// Le client lit la fréquentation venue de France : le total mondial est gonflé
// par des robots de datacenters (États-Unis, Singapour, Allemagne…).
async function umamiGet(websiteId, chemin, start, end, params = {}) {
  const q = new URLSearchParams({
    startAt: String(start.getTime()), endAt: String(end.getTime() + 86_400_000 - 1), country: 'FR', ...params,
  })
  const res = await fetch(`${UMAMI_URL}/api/websites/${websiteId}/${chemin}?${q}`, {
    headers: { Authorization: `Bearer ${umamiKey()}`, Accept: 'application/json' },
  })
  if (!res.ok) throw new Error(`Umami HTTP ${res.status}`)
  return res.json()
}

// null si pas d'id, pas de clé, ou mois antérieur au début de la collecte.
async function umamiTotals(websiteId, start, end) {
  if (!websiteId || !umamiKey() || start < UMAMI_DEBUT) return null
  const s = await umamiGet(websiteId, 'stats', start, end)
  const v = (x) => Number(typeof x === 'object' && x ? x.value : x) || 0 // Umami 2 {value} / 3 nombre
  return { visitors: v(s.visitors), visits: v(s.visits), pageviews: v(s.pageviews) }
}

// Détail du mois : provenance, pages les plus vues, appareils, visites par semaine.
async function umamiDetail(websiteId, start, end) {
  if (!websiteId || !umamiKey() || start < UMAMI_DEBUT) return null
  const m = (type, limit) => umamiGet(websiteId, 'metrics', start, end, { type, limit: String(limit) })
  const [canaux, pages, appareils, serie] = await Promise.all([
    m('channel', 12), m('path', 5), m('device', 6),
    umamiGet(websiteId, 'pageviews', start, end, { unit: 'day', timezone: 'Europe/Paris' }),
  ])
  const parJour = Object.fromEntries((serie.sessions || []).map((x) => [String(x.x).slice(0, 10), Number(x.y) || 0]))
  const semaines = []
  for (let j = 1, fin = end.getUTCDate(); j <= fin; j += 7) {
    const k = Math.min(j + 6, fin)
    let n = 0
    for (let d = j; d <= k; d++) n += parJour[iso(new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), d)))] || 0
    semaines.push({ court: `${j}-${k}${k - j < 6 ? ` (${k - j + 1} j)` : ''}`, visites: n })
  }
  const paire = (l) => l.map((x) => [x.x || '', Number(x.y) || 0])
  return { canaux: paire(canaux), pages: paire(pages), appareils: paire(appareils), semaines }
}

// --- rendu ----------------------------------------------------------------
// Le mail se lit en une minute : verdict, trois chiffres avec flèche, deux
// graphiques sur six mois, puis ce qu'on a fait et ce qu'on attend du client.
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))
const nb = (n) => new Intl.NumberFormat('fr-FR').format(n)
const NUIT = '#0a1b2e', OR = '#ffc53d', AMBRE = '#b45309', GRIS = '#6b7280', TEXTE = '#374151'
const VERT = '#15803d', ORANGE = '#b45309', FOND = '#f7f4ed', TRAIT = '#e5e7eb'
const FONT = 'Arial,Helvetica,sans-serif'

// Sur de petits nombres un pourcentage ment (2 → 3 = « +50 % ») : on donne l'écart.
function tendance(cur, prev, moisPrec) {
  if (prev == null) return ''
  const d = cur - prev
  if (d === 0) return `<span style="color:${GRIS}">= comme en ${esc(moisPrec)}</span>`
  const up = d > 0
  return `<span style="color:${up ? VERT : ORANGE};font-weight:bold">${up ? '▲' : '▼'} ${up ? '+' : '−'}${nb(Math.abs(d))}</span> <span style="color:${GRIS}">vs ${esc(moisPrec)}</span>`
}

function tuile(valeur, libelle, note, accent) {
  return `<td width="33%" valign="top" style="padding:5px">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#fff;border:1px solid ${TRAIT};border-radius:12px"><tr><td style="padding:16px 14px">
      <div style="font:bold 30px/1 ${FONT};color:${accent ? AMBRE : NUIT}">${valeur}</div>
      <div style="font:bold 11px ${FONT};color:${GRIS};letter-spacing:1px;text-transform:uppercase;padding-top:8px">${esc(libelle)}</div>
      <div style="font:12px ${FONT};padding-top:6px">${note || '&nbsp;'}</div>
    </td></tr></table></td>`
}

// Graphique en colonnes : tables et hauteurs en pixels, seule chose que Gmail rende partout.
function colonnes(hist, cle, titre, couleur, hauteur = 100, surligner = true) {
  const maxi = Math.max(...hist.map((x) => x[cle]), 1)
  const barres = hist.map((x, i) => {
    const dernier = surligner ? i === hist.length - 1 : true
    const px = Math.max(Math.round((x[cle] / maxi) * hauteur), 3)
    return `<td align="center" valign="bottom" style="padding:0 3px">
      <div style="font:${dernier ? 'bold' : 'normal'} 12px ${FONT};color:${dernier ? NUIT : GRIS};padding-bottom:4px">${nb(x[cle])}</div>
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td height="${px}" style="height:${px}px;background:${dernier ? couleur : '#e7e2d6'};font-size:0;line-height:0">&nbsp;</td></tr></table></td>`
  }).join('')
  const mois = hist.map((x, i) => { const g = !surligner || i === hist.length - 1; return `<td align="center" style="font:${g ? 'bold' : 'normal'} 11px ${FONT};color:${g ? NUIT : GRIS};padding-top:6px">${esc(x.court)}</td>` }).join('')
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#fff;border:1px solid ${TRAIT};border-radius:12px"><tr><td style="padding:14px 12px 12px">
    <div style="font:bold 11px ${FONT};color:${GRIS};letter-spacing:1px;text-transform:uppercase;padding:0 3px 12px">${esc(titre)}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${barres}</tr><tr>${mois}</tr></table>
  </td></tr></table>`
}

// Texte du mois : `rapports/<AAAA-MM>-seo-<client>.md`
//   « > … »  le verdict, une phrase            (30 mots au plus)
//   « - … »  ce qu'on a fait, 3 puces au plus  (30 mots chacune)
//   « ! … »  ce qu'on attend du client, 2 au plus (30 mots chacune)
//   « # … »  notes internes, jamais dans le mail
const LIMITE_MOTS = 30
function lireTexte(clientId, slug) {
  const path = join(ROOT, 'rapports', `${slug}-seo-${clientId}.md`)
  const t = { verdict: null, faits: [], actions: [], alertes: [], path: `rapports/${slug}-seo-${clientId}.md` }
  if (!existsSync(path)) return t
  for (const l of readFileSync(path, 'utf8').split('\n').map((x) => x.trim())) {
    if (l.startsWith('>')) t.verdict = l.replace(/^>\s*/, '')
    else if (l.startsWith('-')) t.faits.push(l.replace(/^-\s*/, ''))
    else if (l.startsWith('!')) t.actions.push(l.replace(/^!\s*/, ''))
  }
  const mots = (x) => x.split(/\s+/).length
  if (t.verdict && mots(t.verdict) > LIMITE_MOTS) t.alertes.push(`verdict : ${mots(t.verdict)} mots (maximum ${LIMITE_MOTS})`)
  if (t.faits.length > 3) t.alertes.push(`${t.faits.length} puces « - » (maximum 3)`)
  if (t.actions.length > 2) t.alertes.push(`${t.actions.length} lignes « ! » (maximum 2)`)
  for (const x of [...t.faits, ...t.actions]) {
    if (mots(x) > LIMITE_MOTS) t.alertes.push(`${mots(x)} mots (maximum ${LIMITE_MOTS}) : « ${x.slice(0, 50)}… »`)
  }
  return t
}

const aCompleter = (quoi, t) =>
  `<p style="color:${AMBRE};margin:0;font:14px ${FONT}">⚠️ <em>À compléter : ${quoi} dans <code>${t.path}</code>.</em></p>`

const section = (titre, contenu) => `
    <div style="background:#fff;border:1px solid ${TRAIT};border-radius:12px;padding:20px 22px;margin:14px 5px">
      <p style="margin:0 0 12px;font:bold 12px ${FONT};text-transform:uppercase;letter-spacing:1px;color:${AMBRE}">${titre}</p>
      ${contenu}
    </div>`

function liste(items, puce) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${items.map((x, i) => `
      <tr><td width="26" valign="top" style="font:bold 15px/1.5 ${FONT};color:${AMBRE}">${puce === 'n' ? i + 1 + '.' : '✓'}</td>
      <td style="font:15px/1.5 ${FONT};color:${TEXTE};padding-bottom:10px">${esc(x)}</td></tr>`).join('')}</table>`
}

function barre(pct, couleur, valeur) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
    <td width="${Math.max(Math.round(pct), 2)}%" style="background:${couleur};height:16px;font-size:0;line-height:0">&nbsp;</td>
    <td style="font:bold 12px ${FONT};color:${GRIS};padding-left:8px;white-space:nowrap">${valeur}</td></tr></table>`
}
function barres(lignes, couleurs) {
  const maxi = Math.max(...lignes.map(([, n]) => n), 1)
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${lignes.map(([nom, n], i) => `
    <tr><td width="250" style="font:14px ${FONT};color:${TEXTE};padding:5px 0">${esc(nom)}</td>
    <td style="padding:5px 0">${barre((n / maxi) * 100, couleurs(i), nb(n))}</td></tr>`).join('')}</table>`
}
const CANAUX = [
  ['Recherche Google et autres moteurs', ['organicSearch', 'paidSearch', 'organicShopping']],
  ['Accès direct (adresse tapée, favori)', ['direct']],
  ['Réseaux sociaux et vidéos', ['organicSocial', 'paidSocial', 'organicVideo', 'paidVideo']],
  ['Autres sites et assistants IA', null],
]
function canauxLisibles(canaux) {
  const connus = new Set(CANAUX.flatMap(([, cs]) => cs || []))
  return CANAUX.map(([nom, cs]) => [nom, canaux.filter(([c]) => (cs ? cs.includes(c) : !connus.has(c))).reduce((a, [, n]) => a + n, 0)])
    .filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])
}
// « /services/depannage-electrique » → « Dépannage electrique » ; les noms exacts viennent du registre client (pageNames).
function nomPage(chemin, client) {
  const c = chemin.replace(/\/+$/, '') || '/'
  if (client.pageNames?.[c]) return client.pageNames[c]
  if (c === '/') return 'Accueil'
  const d = c.split('/').pop().replace(/-/g, ' ')
  return d.charAt(0).toUpperCase() + d.slice(1)
}
const sousTitre = (t) => `<p style="margin:16px 0 6px;font:bold 11px ${FONT};color:${GRIS};letter-spacing:1px;text-transform:uppercase">${t}</p>`
const mini = (valeur, libelle) => `<td width="25%" align="center" style="padding:4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${FOND};border-radius:10px"><tr><td align="center" style="padding:12px 4px"><div style="font:bold 22px/1 ${FONT};color:${NUIT}">${valeur}</div><div style="font:12px ${FONT};color:${GRIS};padding-top:6px">${esc(libelle)}</div></td></tr></table></td>`

function frequentation(client, win, umami) {
  if (!umami?.cur || !umami.detail) return ''
  const { cur, detail } = umami
  const tel = detail.appareils.filter(([x]) => x === 'mobile' || x === 'tablet').reduce((a, [, n]) => a + n, 0)
  const tout = detail.appareils.reduce((a, [, n]) => a + n, 0) || 1
  return section('La fréquentation de votre site', `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
        ${mini(nb(cur.visitors), 'visiteurs')}${mini(nb(cur.visits), 'visites')}${mini(nb(cur.pageviews), 'pages consultées')}${mini(`${Math.round((tel / tout) * 100)} %`, 'sur téléphone')}
      </tr></table>
      <div style="padding-top:12px">${colonnes(detail.semaines, 'visites', `Visites par semaine en ${win.start.toLocaleDateString('fr-FR', { month: 'long', timeZone: 'UTC' })}`, GRIS, 70, false)}</div>
      ${sousTitre('D\'où viennent vos visiteurs')}
      ${barres(canauxLisibles(detail.canaux), (i) => (i === 0 ? AMBRE : GRIS))}
      ${sousTitre('Les pages les plus vues')}
      ${barres(detail.pages.map(([p, n]) => [nomPage(p, client), n]), () => '#e7e2d6')}
      <p style="font:13px/1.5 ${FONT};color:${GRIS};margin:12px 0 0">Visiteurs situés en France, comptés sans cookie. Les robots qui parcourent le site depuis l'étranger sont écartés.</p>`)
}

function renderEmail(client, win, hist, texte, umami) {
  const cur = hist[hist.length - 1]
  const prev = hist[hist.length - 2]
  const moisPrec = prev ? prev.nom : ''
  const d = prev ? cur.contacts - prev.contacts : 0
  const [couleur, mot] = d > 0 ? [VERT, 'Mois en hausse'] : d < 0 ? [ORANGE, 'Mois plus calme'] : [GRIS, 'Mois stable']
  const tuiles = [
    tuile(nb(cur.contacts), 'Demandes de contact', tendance(cur.contacts, prev?.contacts, moisPrec), true),
    tuile(nb(cur.clicks), 'Visites depuis Google', tendance(cur.clicks, prev?.clicks, moisPrec)),
    umami?.cur
      ? tuile(nb(umami.cur.visitors), 'Visiteurs du site', umami.prev ? tendance(umami.cur.visitors, umami.prev.visitors, moisPrec) : '')
      : tuile(nb(cur.impressions), 'Fois où Google vous a montré', tendance(cur.impressions, prev?.impressions, moisPrec)),
  ].join('')

  return `<!doctype html><html lang="fr"><head><meta charset="utf-8"><title>${esc(client.brand)}, ${esc(win.label)}</title></head>
<body style="margin:0;background:${FOND};font-family:${FONT};color:${NUIT}">
  <div style="max-width:620px;margin:0 auto;padding:24px 12px">
    <div style="background:${NUIT};color:#fff;border-radius:16px;padding:26px 24px;margin:0 5px">
      <p style="margin:0 0 4px;color:${OR};font-size:13px;letter-spacing:2px;text-transform:uppercase">Votre site en ${esc(win.label)}</p>
      <h1 style="margin:0;font-size:24px">${esc(client.brand)}</h1>
    </div>

    <p style="font:16px/1.5 ${FONT};margin:20px 5px 14px">Bonjour ${esc(client.clientName)},</p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td style="padding:0 5px 8px">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-left:5px solid ${couleur}"><tr><td style="padding:4px 0 4px 16px">
        <div style="font:bold 11px ${FONT};color:${couleur};letter-spacing:2px;text-transform:uppercase;padding-bottom:8px">${mot}</div>
        ${texte.verdict
          ? `<div style="font:bold 19px/1.4 ${FONT};color:${NUIT}">${esc(texte.verdict)}</div>`
          : aCompleter('une ligne « > … » (le verdict du mois, une phrase)', texte)}
      </td></tr></table>
    </td></tr></table>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${tuiles}</tr></table>
    <p style="font:13px/1.5 ${FONT};color:${GRIS};margin:6px 5px 0">Demandes de contact : ${nb(cur.phone_call)} clic${cur.phone_call > 1 ? 's' : ''} sur « Appeler » et ${nb(cur.contact_form)} formulaire${cur.contact_form > 1 ? 's' : ''} envoyé${cur.contact_form > 1 ? 's' : ''}.${umami?.cur && !umami.prev ? ' Nouveau compteur de visiteurs, plus complet : comparaison possible dès le mois prochain.' : ''}</p>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:14px"><tr>
      <td width="50%" valign="top" style="padding:0 5px">${colonnes(hist, 'impressions', 'Fois où Google vous a montré', NUIT)}</td>
      <td width="50%" valign="top" style="padding:0 5px">${colonnes(hist, 'clicks', 'Visites depuis Google', AMBRE)}</td>
    </tr></table>
${frequentation(client, win, umami)}
${section('Ce qu\'on a fait ce mois-ci', texte.faits.length ? liste(texte.faits, 'v') : aCompleter('3 puces « - … »', texte))}
${texte.actions.length ? section('Ce dont on a besoin de vous', liste(texte.actions, 'n')) : ''}
    <p style="font:15px/1.5 ${FONT};color:${TEXTE};margin:18px 5px 0">Une question, un projet ? Répondez simplement à ce message.</p>
    <p style="font:15px/1.5 ${FONT};color:${TEXTE};margin:14px 5px 0">Bien à vous,<br><strong>Cap Horn Communications</strong></p>
    <p style="font:12px ${FONT};color:#9ca3af;margin:24px 5px 0">Rapport ${esc(win.label)} · ${esc(client.brand)}</p>
  </div></body></html>`
}

// Les six derniers mois, du plus ancien au mois du rapport.
function sixMois(win) {
  const out = []
  for (let k = 5; k >= 0; k--) {
    const y = win.start.getUTCFullYear(), m = win.start.getUTCMonth() - k
    const start = new Date(Date.UTC(y, m, 1)), end = new Date(Date.UTC(y, m + 1, 0))
    const f = (o) => new Intl.DateTimeFormat('fr-FR', { ...o, timeZone: 'UTC' }).format(start)
    out.push({ start, end, nom: f({ month: 'long' }), court: f({ month: 'short' }).replace('.', '') })
  }
  return out
}

// --- main -----------------------------------------------------------------
const { CLIENTS, VALIDATION } = await import(join(ROOT, 'scripts', 'clients.config.mjs'))
const win = monthWindows(arg('month'))
const only = arg('client')
const targets = only ? CLIENTS.filter((c) => c.id === only) : CLIENTS
if (!targets.length) {
  console.error(`Aucun client${only ? ` « ${only} »` : ''} dans clients.config.mjs.`)
  process.exit(1)
}

const outDir = join(ROOT, 'rapports')
mkdirSync(outDir, { recursive: true })

for (const client of targets) {
  try {
    const hist = await Promise.all(sixMois(win).map(async (mo) => {
      const [calls, gsc] = await Promise.all([
        ga4Conversions(client.ga4PropertyId, mo.start, mo.end),
        gscTotals(client.gscDomain, mo.start, mo.end),
      ])
      return { ...mo, ...calls, ...gsc, contacts: calls.phone_call + calls.contact_form }
    }))
    const cur = hist[hist.length - 1]
    const calls = { cur }
    const gsc = { cur }
    const texte = lireTexte(client.id, win.slug)
    const seo = { ready: Boolean(texte.verdict && texte.faits.length) }
    let umami = null
    try {
      const [ucur, uprev, detail] = await Promise.all([
        umamiTotals(client.umamiWebsiteId, win.start, win.end),
        umamiTotals(client.umamiWebsiteId, win.prevStart, win.prevEnd),
        umamiDetail(client.umamiWebsiteId, win.start, win.end),
      ])
      umami = { cur: ucur, prev: uprev, detail }
    } catch (e) {
      console.warn(`   ⚠️ Umami ignoré : ${e.message}`)
    }
    const html = renderEmail(client, win, hist, texte, umami)

    const file = join(outDir, `${win.slug}-${client.id}.html`)
    writeFileSync(file, html)

    const contacts = calls.cur.phone_call + calls.cur.contact_form
    console.log(`✅ ${client.brand} — ${win.label}`)
    console.log(`   ${contacts} demande(s) : ${calls.cur.phone_call} appel(s) + ${calls.cur.contact_form} formulaire(s) · Google : ${gsc.cur.impressions} impr / ${gsc.cur.clicks} clics`)
    if (umami?.cur) console.log(`   Umami (France) : ${umami.cur.visitors} visiteurs / ${umami.cur.pageviews} pages vues`)
    console.log(`   Brouillon : ${file}${seo.ready ? '' : '  ⚠️ texte à compléter (verdict « > » et puces « - »)'}`)
    for (const a of texte.alertes) console.log(`   ⚠️ trop long — ${a}`)
  } catch (e) {
    console.error(`❌ ${client.brand} : ${e.message}`)
  }
}

console.log(`\nDestinataire de validation (toi) : ${VALIDATION.recipient}. Rien n'a été envoyé au client.`)
