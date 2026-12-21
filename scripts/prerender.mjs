#!/usr/bin/env node
/**
 * Pré-rendu HTML statique des routes SEO (étape post-build).
 *
 * POURQUOI
 * Le site est une SPA Vite : Vercel sert le même `index.html` (3,8 ko) pour
 * TOUTES les URLs. Titre, meta description, canonical, robots, H1, contenu et
 * données structurées sont injectés par React APRÈS chargement du JS. Sans
 * exécution du JS, Google voit donc 80 pages strictement identiques, portant
 * toutes le titre de l'accueil — y compris les pages censées être en `noindex`,
 * dont la balise n'apparaît qu'après rendu.
 * Constat mesuré (GSC, 28 j au 2026-07-28) : l'accueil, seule page dont le HTML
 * est réellement servi, est en position ~6-10 ; les pages communes, pourtant
 * dotées de 700 à 1 100 caractères de contenu unique, plafonnent entre 21 et 44.
 *
 * CE QUE FAIT LE SCRIPT
 * Pour chaque route SEO, il écrit `dist/<route>/index.html` : un clone de
 * `dist/index.html` dont le <head> porte les vraies balises de la page et dont
 * `#root` contient une version HTML du contenu (H1, texte, FAQ, liens internes,
 * JSON-LD). Vercel sert ce fichier en priorité (le filesystem passe avant les
 * rewrites), donc crawlers et navigateurs reçoivent du HTML complet.
 *
 * POURQUOI C'EST SANS RISQUE POUR L'APPLI
 * `main.tsx` monte React avec `createRoot(...).render(...)` et non
 * `hydrateRoot(...)` : au montage, React remplace intégralement le contenu de
 * `#root`. Aucun risque de « hydration mismatch ». Le contenu pré-rendu n'est
 * qu'un état initial, visible le temps du chargement du JS — ce qui améliore
 * aussi le premier affichage.
 *
 * IMPORTANT : le texte pré-rendu doit rester le MÊME que celui rendu par React
 * (mêmes titres, même contenu). Il est donc dérivé des mêmes sources
 * (`src/data/localCities.ts`, `src/data/miseAuxNormes.ts`,
 * `src/data/pagesContent.ts`, `src/data/servicesContent.ts`, tables Supabase)
 * plutôt que réécrit à la main.
 * L'accueil, /services et /about reprennent toutes leurs sections, l'appel à
 * l'action et le pied de page : les robots des IA (ChatGPT, Perplexity)
 * n'exécutent pas le JavaScript et ne lisent que ce HTML.
 *
 * VRAIE 404
 * `vercel.json` ne réécrit plus toutes les URL vers index.html : une adresse
 * sans fichier dans `dist/` reçoit `dist/404.html` (écrit ici) avec le statut
 * 404. Toute route réelle doit donc avoir son fichier pré-rendu. En production
 * (`VERCEL_ENV=production`), le script échoue si Supabase ne répond pas ou si
 * une URL du sitemap ou un lien interne ne correspond à aucun fichier : Vercel
 * garde alors le déploiement précédent au lieu de publier des pages en 404.
 *
 * Usage : node scripts/prerender.mjs   (appelé par `npm run build`)
 */
import { build } from 'esbuild'
import { createClient } from '@supabase/supabase-js'
import * as dotenv from 'dotenv'
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, readdirSync, statSync } from 'fs'
import { join, dirname, resolve, basename } from 'path'
import { pathToFileURL } from 'url'

dotenv.config()

const DIST = 'dist'
// Build de production sur Vercel : les contrôles deviennent bloquants.
const STRICT = process.env.VERCEL_ENV === 'production' || process.env.PRERENDER_STRICT === '1'
const SITE = process.env.VITE_SITE_URL || 'https://www.rplb-electricite.fr'
const SITE_NAME = process.env.VITE_COMPANY_NAME || 'RPLB Électricité'
const PHONE = process.env.VITE_CONTACT_PHONE || '07 86 17 22 82'
// Numéro affiché par Hero, ContactCTA et Header (même variable, même repli).
const URGENCE_PHONE = process.env.VITE_URGENCE_PHONE || '06 XX XX XX XX'
// Pied de page : même variable, repli dans pagesContent.footerContent.
const BUSINESS_ADDRESS = process.env.VITE_BUSINESS_ADDRESS
const BUSINESS_LAT = process.env.VITE_BUSINESS_LAT || '49.2667'
const BUSINESS_LNG = process.env.VITE_BUSINESS_LNG || '2.8833'
const BRAND_IMAGE =
  'https://hgcpddzpqzfxrvfipsii.supabase.co/storage/v1/object/public/rplb-media/logo-rplb.png'

const DEFAULT_DESCRIPTION =
  "Électricien professionnel à Longueil-Sainte-Marie. Installation, dépannage, rénovation électrique. Intervention rapide dans l'Oise. Devis gratuit."

/** Échappe le texte destiné à un nœud HTML ou à un attribut. */
const esc = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

/** Échappe une chaîne insérée dans un <script type="application/ld+json">. */
const escJsonLd = (obj) => JSON.stringify(obj).replace(/</g, '\\u003c')

/**
 * Charge un module de données `src/data/*.ts` depuis Node en le transpilant à
 * la volée avec esbuild (déjà installé comme dépendance de Vite).
 */
async function loadDataModule(entry) {
  // Un fichier par module : l'import ESM est mis en cache par URL.
  const tmp = join(DIST, `.prerender-${basename(entry, '.ts')}.mjs`)
  await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: tmp,
    logLevel: 'silent',
  })
  // pathToFileURL : le chemin du projet contient des espaces (« Sites clients »).
  const mod = await import(pathToFileURL(resolve(tmp)).href)
  rmSync(tmp, { force: true })
  return mod
}

// Meta description : coupe au dernier mot entier sous la limite (même règle
// côté client dans ServiceDetail.tsx, pour que le HTML brut et le rendu JS
// servent la même description).
function metaDescription(text, max = 158) {
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max)
  return cut.slice(0, cut.lastIndexOf(' ')).replace(/[\s,;:.—-]+$/, '') + '…'
}

/** Récupère services et articles publiés (optionnel : sans credentials, on saute). */
async function loadDynamicContent() {
  const url = process.env.VITE_SUPABASE_URL
  const key = process.env.VITE_SUPABASE_ANON_KEY
  if (!url || !key) {
    const msg = 'VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY absentes : services et articles non pré-rendus.'
    // Sans fichier pré-rendu, ces pages répondraient 404 (plus de repli SPA).
    if (STRICT) throw new Error(msg)
    console.warn(`⚠️  ${msg}`)
    return { services: [], articles: [] }
  }
  const supabase = createClient(url, key)
  const [svc, art] = await Promise.all([
    supabase.from('services').select('*').eq('is_active', true),
    supabase.from('articles').select('*').eq('is_published', true),
  ])
  if (svc.error) console.warn('⚠️  Services non récupérés :', svc.error.message)
  if (art.error) console.warn('⚠️  Articles non récupérés :', art.error.message)
  if (STRICT && (svc.error || art.error || !(svc.data || []).length)) {
    throw new Error('Supabase : services ou articles non récupérés, pré-rendu incomplet.')
  }
  return { services: svc.data || [], articles: art.data || [] }
}

/**
 * Produit le HTML d'une page à partir du template `dist/index.html`.
 * Remplace les balises du <head> déjà présentes (elles portent les valeurs de
 * l'accueil) et injecte le contenu dans `#root`.
 */
function renderPage(
  template,
  { path, title, description, keywords, noindex, bodyHtml, jsonLd, noCanonical }
) {
  const canonical = path === '/' ? `${SITE}/` : `${SITE}${path}`
  const robots = noindex
    ? 'noindex, follow'
    : 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1'

  let html = template

  const replaceOrWarn = (regex, replacement, label) => {
    if (!regex.test(html)) {
      throw new Error(
        `Pré-rendu impossible : balise « ${label} » introuvable dans dist/index.html. ` +
          `Le template a changé — mettre à jour scripts/prerender.mjs.`
      )
    }
    html = html.replace(regex, replacement)
  }

  replaceOrWarn(/<title>[\s\S]*?<\/title>/, `<title>${esc(title)}</title>`, 'title')
  replaceOrWarn(
    /<meta name="description"[^>]*>/,
    `<meta name="description" content="${esc(description)}" />`,
    'meta description'
  )
  replaceOrWarn(
    /<link rel="canonical"[^>]*>/,
    `<link rel="canonical" href="${esc(canonical)}" />`,
    'canonical'
  )
  replaceOrWarn(/<meta name="robots"[^>]*>/, `<meta name="robots" content="${robots}" />`, 'robots')

  // googlebot / bingbot portent les mêmes directives d'indexation.
  html = html
    .replace(/<meta name="googlebot"[^>]*>/, `<meta name="googlebot" content="${robots}" />`)
    .replace(/<meta name="bingbot"[^>]*>/, `<meta name="bingbot" content="${robots}" />`)
    .replace(
      /<meta name="keywords"[^>]*>/,
      keywords ? `<meta name="keywords" content="${esc(keywords)}" />` : ''
    )
    .replace(
      /<meta property="og:title"[^>]*>/,
      `<meta property="og:title" content="${esc(title)}" />`
    )
    .replace(
      /<meta property="og:description"[^>]*>/,
      `<meta property="og:description" content="${esc(description)}" />\n    ` +
        `<meta property="og:url" content="${esc(canonical)}" />\n    ` +
        `<meta property="og:image" content="${esc(BRAND_IMAGE)}" />`
    )
    .replace(
      /<meta name="twitter:card"[^>]*>/,
      `<meta name="twitter:card" content="summary_large_image" />\n    ` +
        `<meta name="twitter:title" content="${esc(title)}" />\n    ` +
        `<meta name="twitter:description" content="${esc(description)}" />\n    ` +
        `<meta name="twitter:image" content="${esc(BRAND_IMAGE)}" />`
    )

  // Les JSON-LD sont placés DANS #root : React les remplace au montage, ce qui
  // évite d'avoir en double ceux qu'émettent les composants côté client.
  const schemas = (jsonLd || [])
    .map((s) => `<script type="application/ld+json">${escJsonLd(s)}</script>`)
    .join('\n')

  // Page 404 : servie pour n'importe quelle adresse inconnue, elle ne doit
  // déclarer ni adresse canonique ni og:url.
  if (noCanonical) {
    html = html
      .replace(/\s*<link rel="canonical"[^>]*>/, '')
      .replace(/\s*<meta property="og:url"[^>]*>/, '')
  }

  const shell = `<div id="root">${bodyHtml || ''}${schemas}</div>`
  if (!/<div id="root"><\/div>/.test(html)) {
    throw new Error('Pré-rendu impossible : <div id="root"></div> introuvable dans dist/index.html.')
  }
  return html.replace(/<div id="root"><\/div>/, shell)
}

/** Fichier servi par Vercel pour une route : `dist/<route>/index.html`. */
const routeFile = (path) =>
  path === '/' ? join(DIST, 'index.html') : join(DIST, path, 'index.html')

function writePage(path, html) {
  const file = routeFile(path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, html, 'utf8')
}

/** Image du contenu pré-rendu : même `src` et même `alt` que le composant React. */
const img = (src, alt, { lazy = false } = {}) =>
  src
    ? `<p><img src="${esc(src)}" alt="${esc(alt)}"${lazy ? ' loading="lazy"' : ''} decoding="async" style="max-width:100%;height:auto;border-radius:12px" /></p>`
    : ''

/** Lien `tel:` construit comme dans les composants React. */
const telHref = (phone) => `tel:${String(phone).replace(/\s/g, '')}`

// Pied de page pré-rendu, commun à toutes les pages comme Footer.tsx. Renseigné
// dans main() une fois `pagesContent.ts` chargé.
let footerHtml = ''

// Menu du haut pré-rendu, mêmes liens que Header.tsx (pagesContent.headerNavLinks).
let headerHtml = ''

const buildHeader = (links) =>
  `<nav aria-label="Menu principal">${links
    .map((l) => `<a href="${esc(l.path)}">${esc(l.label)}</a>`)
    .join(' &middot; ')}</nav>`

/**
 * Pied de page : miroir de Footer.tsx (liens services, pages, communes,
 * coordonnées). C'est lui qui relie /about et /urgence depuis toutes les pages.
 */
const buildFooter = (f) => {
  const list = (items) => `<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>`
  const address = BUSINESS_ADDRESS || f.defaultAddress
  return `
<footer>
<p><strong>${esc(SITE_NAME)}</strong> — ${esc(f.description)}</p>
<h2>${esc(f.servicesHeading)}</h2>
${list([...f.serviceLinks, ...f.extraLinks].map((l) => `<a href="${esc(l.path)}">${esc(l.label)}</a>`))}
<h2>${esc(f.zoneHeading)}</h2>
${list(f.cityLinks.map((c) => `<a href="/electricien/${esc(c.slug)}">Électricien ${esc(c.name)}</a>`))}
<h2>${esc(f.contactHeading)}</h2>
${list([
  `${esc(f.phoneNames.contact)} : <a href="${telHref(PHONE)}">${esc(PHONE)}</a>`,
  `${esc(f.phoneNames.urgence)} : <a href="${telHref(URGENCE_PHONE)}">${esc(URGENCE_PHONE)}</a>`,
  `<a href="mailto:${esc(f.email)}">${esc(f.email)}</a>`,
  esc(address),
])}
<p><a href="/mentions-legales">${esc(f.legalLink)}</a></p>
</footer>`
}

/** Enveloppe de mise en page du contenu pré-rendu (visible avant le montage React). */
const shellLayout = (inner) => `
<div style="font-family:Archivo,system-ui,-apple-system,sans-serif;color:#0A1B2E;max-width:960px;margin:0 auto;padding:2rem 1.25rem;line-height:1.6">
${headerHtml}
${inner}
<p style="margin-top:2rem"><a href="/contact">Demander un devis gratuit</a> &middot; <a href="tel:+33786172282">${esc(PHONE)}</a></p>
${footerHtml}
</div>`

/** Schéma de l'établissement, identique à celui du composant SEO (#organization). */
const organizationSchema = () => ({
  '@context': 'https://schema.org',
  '@type': 'Electrician',
  '@id': `${SITE}#organization`,
  name: SITE_NAME,
  image: BRAND_IMAGE,
  telephone: PHONE,
  email: 'rplb.electricite@gmail.com',
  url: SITE,
  address: {
    '@type': 'PostalAddress',
    streetAddress: 'Longueil-Sainte-Marie',
    addressLocality: 'Longueil-Sainte-Marie',
    postalCode: '60126',
    addressRegion: 'Hauts-de-France',
    addressCountry: 'FR',
  },
  geo: { '@type': 'GeoCoordinates', latitude: BUSINESS_LAT, longitude: BUSINESS_LNG },
  areaServed: [
    { '@type': 'City', name: 'Longueil-Sainte-Marie' },
    { '@type': 'City', name: 'Compiègne' },
    { '@type': 'State', name: 'Oise' },
  ],
  priceRange: '€€',
  openingHoursSpecification: [
    {
      '@type': 'OpeningHoursSpecification',
      dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
      opens: '08:00',
      closes: '18:00',
    },
  ],
  // Même valeur que SEO.tsx : profil Google Business (CID réel).
  sameAs: ['https://www.google.com/maps?cid=11394334929053269026'],
})

const breadcrumbSchema = (crumbs) => ({
  '@context': 'https://schema.org',
  '@type': 'BreadcrumbList',
  itemListElement: crumbs.map((c, i) => ({
    '@type': 'ListItem',
    position: i + 1,
    name: c.name,
    item: c.url,
  })),
})

/**
 * FAQ des pages communes — doit rester le miroir exact de celle affichée par
 * `src/pages/LocalLanding.tsx`.
 */
const cityFaq = (cityName) => [
  {
    q: `Combien coûte une intervention d'électricien à ${cityName} ?`,
    a: `Le coût d'une intervention dépend de la nature des travaux. Pour un dépannage urgent à ${cityName}, comptez entre 80€ et 150€ pour le déplacement et la première heure. Pour une installation complète ou une rénovation, nous proposons des devis gratuits adaptés à vos besoins.`,
  },
  {
    q: `Intervenez-vous en urgence à ${cityName} ?`,
    a: `Oui, nous intervenons en urgence à ${cityName} et dans toute l'Oise. Disponibles du lundi au vendredi de 8h à 18h, nous pouvons traiter vos urgences électriques rapidement. Pour les urgences en dehors des horaires, contactez-nous au 07 85 54 70 68.`,
  },
  {
    q: 'Êtes-vous certifiés et assurés ?',
    a: `Oui, RPLB Électricité est certifié Qualifelec et RGE (Reconnu Garant de l'Environnement). Nous disposons d'une assurance décennale et tous nos travaux sont conformes aux normes NF C 15-100. Plus de 25 ans d'expérience à votre service à ${cityName} et dans l'Oise.`,
  },
  {
    q: `Proposez-vous des devis gratuits à ${cityName} ?`,
    a: `Oui, tous nos devis sont gratuits et sans engagement. Que ce soit pour une installation neuve, une rénovation électrique, une mise aux normes ou l'installation d'une borne de recharge, nous vous proposons un devis détaillé adapté à vos besoins à ${cityName}.`,
  },
]

/**
 * Corps HTML de l'accueil, de /services et de /about : miroir des sections
 * rendues par Home.tsx, Services.tsx et About.tsx (avec Hero, TrustBadges,
 * GoogleReviewsCarousel, ContactCTA et Footer), textes lus dans
 * `src/data/pagesContent.ts` et services/articles dans Supabase.
 */
function buildRichBodies({ content, servicesSorted, articlesSorted }) {
  const {
    homeHero,
    homeServices,
    homeTeam,
    homeZone,
    interventionCities,
    homeBrands,
    homeArticles,
    trustItems,
    reviewsBlock,
    googleReviews,
    contactCta,
    servicesPage,
    aboutPage,
  } = content

  const ul = (items) => (items.length ? `<ul>${items.map((i) => `<li>${i}</li>`).join('')}</ul>` : '')

  // ServiceCard : titre, description courte, tarif ou « Devis gratuit ».
  const serviceCards = (list) =>
    list
      .map(
        (s) =>
          img(s.image, s.title, { lazy: true }) +
          `<h3><a href="/services/${esc(s.slug)}">${esc(s.title)}</a></h3>` +
          `<p>${esc(s.short_description)}</p>` +
          `<p>${esc(s.price_info || 'Devis gratuit')}</p>`
      )
      .join('\n')

  const trustBlock = () =>
    ul(trustItems.map((t) => `<strong>${esc(t.name)}</strong> : ${esc(t.description)}`))

  const contactBlock = () => `
<h2>${esc(contactCta.headingLead)} ${esc(contactCta.headingAccent)}</h2>
<p>${esc(contactCta.text)}</p>
<p><a href="${telHref(URGENCE_PHONE)}">${esc(URGENCE_PHONE)}</a> &middot; <a href="/contact">${esc(contactCta.ctaQuote)}</a></p>
<p>${esc(contactCta.footnote)}</p>`

  // GoogleReviewsCarousel : la note moyenne (5.0 affiché « 5 ») et tous les avis
  // du carrousel, qui défilent un par un à l'écran.
  const reviewsHtml = () => `
<h2>${esc(reviewsBlock.heading)}</h2>
<p>${esc(String(5.0))} — ${googleReviews.length} avis</p>
${googleReviews
  .map(
    (r) =>
      `<blockquote><p>"${esc(r.comment)}"</p><p>${esc(r.reviewerName)}${r.date ? ` · ${esc(r.date)}` : ''}${r.visitDate ? ` · ${esc(r.visitDate)}` : ''}</p></blockquote>`
  )
  .join('\n')}
<p>${esc(reviewsBlock.invite)}</p>`

  // Home.tsx : 6 services et 3 derniers articles, comme ses requêtes Supabase.
  const homeArticlesHtml = () => {
    const latest = articlesSorted.slice(0, 3)
    if (!latest.length) return ''
    return `
<p>${esc(homeArticles.eyebrow)}</p>
<h2>${esc(homeArticles.heading)}</h2>
${latest
  .map(
    (a) =>
      `<h3><a href="/blog/${esc(a.slug)}">${esc(a.title)}</a></h3>` +
      (a.excerpt ? `<p>${esc(a.excerpt)}</p>` : '') +
      (a.published_at ? `<p>${esc(new Date(a.published_at).toLocaleDateString('fr-FR'))}</p>` : '')
  )
  .join('\n')}
<p><a href="/blog">${esc(homeArticles.linkAll)}</a></p>`
  }

  const home = shellLayout(`
<p>${esc(homeHero.badge)}</p>
<h1>${esc(homeHero.titleLead)} ${esc(homeHero.titleAccent)}</h1>
<p>${esc(homeHero.subtitle)}</p>
<p><a href="${telHref(URGENCE_PHONE)}">${esc(URGENCE_PHONE)}</a> &middot; <a href="/contact">${esc(homeHero.ctaQuote)}</a></p>
${ul([`<strong>${esc(homeHero.rating)}</strong> ${esc(homeHero.ratingSuffix)}`, ...homeHero.proofs.map(esc)])}
${img(homeHero.photoUrl, homeHero.photoAlt)}
<p>${esc(homeHero.photoName)}, ${esc(homeHero.photoRole)}</p>
${trustBlock()}
<p>${esc(homeServices.eyebrow)}</p>
<h2>${esc(homeServices.headingLine1)} ${esc(homeServices.headingLine2)}</h2>
${serviceCards(servicesSorted.slice(0, 6))}
<p><a href="/services">${esc(homeServices.linkAll)}</a></p>
<p>${esc(homeTeam.eyebrow)}</p>
<h2>${esc(homeTeam.heading)}</h2>
<p>${esc(homeTeam.text)}</p>
${ul(homeTeam.engagements.map(esc))}
${reviewsHtml()}
<p>${esc(homeZone.eyebrow)}</p>
<h2>${esc(homeZone.heading)}</h2>
<p>${esc(homeZone.text)}</p>
${ul(interventionCities.map((c) => `<a href="/electricien/${esc(c.slug)}">${esc(c.name)}</a>`))}
<p>${esc(homeBrands.heading)}</p>
${ul(homeBrands.brands.map(esc))}
${homeArticlesHtml()}
${contactBlock()}`)

  const services = shellLayout(`
<h1>${esc(servicesPage.h1)}</h1>
<p>${esc(servicesPage.intro)}</p>
${serviceCards(servicesSorted)}
<p>${esc(servicesPage.cityLink.before)}<a href="/electricien/${esc(servicesPage.cityLink.slug)}">${esc(servicesPage.cityLink.anchor)}</a>${esc(servicesPage.cityLink.after)}</p>
${contactBlock()}`)

  const a = aboutPage
  const about = shellLayout(`
<h1>${esc(a.h1)}</h1>
<p>${esc(a.intro)}</p>
<h2>${esc(a.historyHeading)}</h2>
<p>${esc(a.historyFirst.before)}<strong>${esc(a.historyFirst.strong)}</strong>${esc(a.historyFirst.after)}</p>
${a.history.map((p) => `<p>${esc(p)}</p>`).join('\n')}
<h2>${esc(a.figuresHeading)}</h2>
${ul(a.figures.map((f) => `<strong>${esc(f.value)}</strong> ${esc(f.label)}`))}
<h2>${esc(a.valuesHeading)}</h2>
${a.values.map((v) => `<h3>${esc(v.title)}</h3><p>${esc(v.text)}</p>`).join('\n')}
${trustBlock()}
<h2>${esc(a.zoneHeading)}</h2>
<p>${esc(a.zoneText)}</p>
${ul(a.zoneCities.map(esc))}
${contactBlock()}`)

  return { '/': home, '/services': services, '/about': about }
}

async function main() {
  const templatePath = join(DIST, 'index.html')
  if (!existsSync(templatePath)) {
    throw new Error(`${templatePath} introuvable : lancer \`vite build\` avant le pré-rendu.`)
  }
  const template = readFileSync(templatePath, 'utf8')

  const { LOCAL_CITIES, shouldIndexCity } = await loadDataModule('src/data/localCities.ts')
  const { miseAuxNormes, MISE_AUX_NORMES_PATH } = await loadDataModule('src/data/miseAuxNormes.ts')
  const content = await loadDataModule('src/data/pagesContent.ts')
  const { getServiceContent, serviceDetailLabels, servicePriceLabel } = await loadDataModule(
    'src/data/servicesContent.ts'
  )
  footerHtml = buildFooter(content.footerContent)
  headerHtml = buildHeader(content.headerNavLinks)
  const cities = Object.values(LOCAL_CITIES)
  const indexedCities = cities.filter(shouldIndexCity).sort((a, b) => b.priority - a.priority)

  // Services et articles (Supabase) chargés d'abord : leurs liens servent au
  // maillage de toutes les pages pré-rendues, pas seulement à leurs fiches.
  const { services, articles } = await loadDynamicContent()
  const servicesSorted = services
    .filter((s) => s.slug)
    .sort((a, b) => (a.order_index ?? 0) - (b.order_index ?? 0))
  const articlesSorted = articles
    .filter((a) => a.slug)
    .sort((a, b) => String(b.published_at || '').localeCompare(String(a.published_at || '')))
  const serviceLinks = (exceptSlug) =>
    servicesSorted
      .filter((s) => s.slug !== exceptSlug)
      .map((s) => `<li><a href="/services/${s.slug}">${esc(s.title || s.slug)}</a></li>`)
      .concat(`<li><a href="${MISE_AUX_NORMES_PATH}">Mise aux normes électrique</a></li>`)
      .join('')
  const servicesBlock = (heading, exceptSlug) => {
    const items = serviceLinks(exceptSlug)
    return items ? `\n<h2>${esc(heading)}</h2>\n<ul>${items}</ul>` : ''
  }
  // Communes indexables, comme le pied de page React (Footer.tsx) : sans ce
  // bloc, le HTML brut des fiches services et des articles ne reliait aucune
  // page /electricien/<ville>.
  const zonesBlock = (heading) => {
    const items = indexedCities
      .map((c) => `<li><a href="/electricien/${c.slug}">Électricien à ${esc(c.name)}</a></li>`)
      .join('')
    return items ? `\n<h2>${esc(heading)}</h2>\n<ul>${items}</ul>` : ''
  }
  const articlesBlock = () => {
    const items = articlesSorted
      .map((a) => `<li><a href="/blog/${a.slug}">${esc(a.title || a.slug)}</a></li>`)
      .join('')
    return items ? `\n<h2>Nos articles</h2>\n<ul>${items}</ul>` : ''
  }

  let count = 0

  // --- Pages statiques ------------------------------------------------------
  const staticPages = [
    {
      path: '/',
      // Aligné sur Home.tsx et index.html (PR #11) : cible « électricien Oise »
      title: `Électricien dans l'Oise — Compiègne & Senlis | ${SITE_NAME}`,
      description: `Électricien dans l'Oise : RPLB intervient à Compiègne, Senlis, Noyon et alentours. Dépannage, installation, rénovation, mise aux normes. Devis gratuit.`,
    },
    {
      path: '/services',
      title: `Nos services d'électricité dans l'Oise | ${SITE_NAME}`,
      description: `Tous les services de RPLB Électricité dans l'Oise : installation électrique neuve, rénovation, dépannage, mise aux normes, domotique, climatisation, alarme et borne de recharge. Devis gratuit.`,
    },
    {
      path: '/realisations',
      title: `Nos réalisations d'électricité dans l'Oise | ${SITE_NAME}`,
      description: `Découvrez les chantiers réalisés par RPLB Électricité dans l'Oise : installations neuves, rénovations électriques, mises aux normes, domotique et bornes de recharge.`,
      h1: 'Nos réalisations',
      intro: `Quelques chantiers menés par RPLB Électricité chez des particuliers et des professionnels de l'Oise.`,
    },
    {
      path: '/blog',
      title: `Conseils d'électricien — le blog | ${SITE_NAME}`,
      description: `Conseils pratiques d'un électricien de l'Oise : normes NF C 15-100, rénovation électrique, dépannage, domotique, borne de recharge pour véhicule électrique.`,
      h1: `Conseils d'électricien`,
      intro: `Nos articles pour comprendre vos installations électriques et faire les bons choix.`,
    },
    {
      path: '/about',
      title: `À propos de RPLB Électricité, électricien dans l'Oise | ${SITE_NAME}`,
      description: `RPLB Électricité, artisan électricien à Longueil-Sainte-Marie (60126). Plus de 25 ans d'expérience, certifié Qualifelec et RGE, assurance décennale.`,
    },
    {
      path: '/contact',
      title: `Contact et devis gratuit | ${SITE_NAME}`,
      description: `Contactez RPLB Électricité, électricien à Longueil-Sainte-Marie (60126). Devis gratuit sous 24h. Téléphone ${PHONE}.`,
      h1: 'Contact et devis gratuit',
      intro: `Une question, un projet, un dépannage ? Appelez le ${PHONE} ou décrivez-nous votre besoin : nous répondons sous 24h et le devis est gratuit.`,
    },
    {
      path: '/urgence',
      title: `Dépannage électrique urgent dans l'Oise | ${SITE_NAME}`,
      description: `Panne électrique, disjoncteur qui saute, coupure de courant ? RPLB Électricité intervient en urgence dans l'Oise du lundi au vendredi de 8h à 18h.`,
      h1: `Dépannage électrique urgent dans l'Oise`,
      intro: `Panne de courant, disjoncteur qui saute, tableau électrique hors service : nous intervenons rapidement dans l'Oise, du lundi au vendredi de 8h à 18h.`,
    },
    {
      path: '/mentions-legales',
      title: `Mentions légales | ${SITE_NAME}`,
      description: `Mentions légales du site de RPLB Électricité, électricien à Longueil-Sainte-Marie (60126).`,
      h1: 'Mentions légales',
      intro: `Informations légales relatives au site rplb-electricite.fr.`,
      noindex: false,
    },
  ]

  // Accueil, /services et /about : contenu complet, construit plus bas.
  const richBodies = buildRichBodies({ content, servicesSorted, articlesSorted })

  for (const page of staticPages) {
    if (richBodies[page.path]) {
      writePage(
        page.path,
        renderPage(template, {
          path: page.path,
          title: page.title,
          description: page.description,
          noindex: false,
          bodyHtml: richBodies[page.path],
          jsonLd: [organizationSchema()],
        })
      )
      count++
      continue
    }
    const links = indexedCities
      .map((c) => `<li><a href="/electricien/${c.slug}">Électricien à ${esc(c.name)}</a></li>`)
      .join('')
    const bodyHtml = shellLayout(`
<h1>${esc(page.h1)}</h1>
<p>${esc(page.intro)}</p>${page.path === '/blog' ? articlesBlock() : ''}${servicesBlock('Nos services')}
<h2>Nos zones d'intervention</h2>
<ul>${links}</ul>`)

    writePage(
      page.path,
      renderPage(template, {
        path: page.path,
        title: page.title,
        description: page.description,
        noindex: false,
        bodyHtml,
        jsonLd: [organizationSchema()],
      })
    )
    count++
  }

  // --- Mise aux normes électrique (src/data/miseAuxNormes.ts) ---------------
  {
    const m = miseAuxNormes
    const url = `${SITE}${MISE_AUX_NORMES_PATH}`
    const sectionsHtml = m.sections
      .map(
        (sec) =>
          `<h2>${esc(sec.heading)}</h2>` +
          (sec.paragraphs || []).map((p) => `<p>${esc(p)}</p>`).join('') +
          (sec.items ? `<ul>${sec.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : '')
      )
      .join('\n')
    const faqHtml = m.faq.map((f) => `<h3>${esc(f.q)}</h3><p>${esc(f.a)}</p>`).join('')
    const cityLinks = indexedCities
      .map((c) => `<li><a href="/electricien/${c.slug}">Électricien à ${esc(c.name)}</a></li>`)
      .join('')
    const bodyHtml = shellLayout(`
<h1>${esc(m.h1)}</h1>
<p>${esc(m.intro)}</p>
${sectionsHtml}
<p>Pour aller plus loin : <a href="/blog/installation-electrique-normes-nf-c-15-100">la norme NF C 15-100</a>, <a href="/blog/renovation-electrique-maison-ancienne-guide">la rénovation électrique d'une maison ancienne</a>, <a href="/services/renovation-electrique">notre service de rénovation électrique</a>.</p>
<h2>Questions fréquentes</h2>
${faqHtml}
<h2>Mise aux normes électrique près de chez vous</h2>
<ul>${cityLinks}</ul>`)
    writePage(
      MISE_AUX_NORMES_PATH,
      renderPage(template, {
        path: MISE_AUX_NORMES_PATH,
        title: `${m.title} | ${SITE_NAME}`,
        description: m.description,
        noindex: false,
        bodyHtml,
        jsonLd: [
          organizationSchema(),
          breadcrumbSchema([
            { name: 'Accueil', url: `${SITE}/` },
            { name: 'Mise aux normes électrique', url },
          ]),
          {
            '@context': 'https://schema.org',
            '@type': 'Service',
            '@id': `${url}#service`,
            name: 'Mise aux normes électrique',
            serviceType: 'Mise aux normes électrique',
            description: m.description,
            provider: { '@id': `${SITE}#organization` },
            url,
            areaServed: { '@type': 'State', name: 'Oise' },
          },
          {
            '@context': 'https://schema.org',
            '@type': 'FAQPage',
            mainEntity: m.faq.map((f) => ({
              '@type': 'Question',
              name: f.q,
              acceptedAnswer: { '@type': 'Answer', text: f.a },
            })),
          },
        ],
      })
    )
    count++
  }

  // --- Pages communes -------------------------------------------------------
  for (const city of cities) {
    const isCompiegne = city.slug === 'compiegne'
    const noindex = !shouldIndexCity(city)

    // Miroir de la logique de src/pages/LocalLanding.tsx.
    const rawTitle =
      city.meta_title ??
      (isCompiegne
        ? 'Électricien Compiègne (60200) | Dépannage & Rénovation'
        : `Électricien ${city.name} (${city.postalCode})`)
    const title = city.meta_title ? rawTitle : `${rawTitle} | ${SITE_NAME}`
    const description =
      city.meta_description ??
      (isCompiegne
        ? `Électricien professionnel à Compiègne (60200) dans l'Oise. Dépannage électrique urgent, installation neuve, rénovation électrique. Intervention rapide dans tous les quartiers de Compiègne : Centre-ville, Royallieu, Clos des Roses, Saint-Lazare. Devis gratuit. Certifié Qualifelec et RGE.`
        : `Électricien professionnel à ${city.name} dans l'Oise. Dépannage, installation, rénovation électrique. Intervention rapide à ${city.name} et alentours. Devis gratuit.`)
    const keywords = isCompiegne
      ? 'électricien compiègne, électricien compiègne 60200, dépannage électrique compiègne, installation électrique compiègne, électricien oise'
      : `électricien ${city.name}, dépannage électrique ${city.name}, installation électrique ${city.name}, électricien ${city.postalCode}, électricien Oise`

    const faq = cityFaq(city.name)
    const faqHtml = faq
      .map((f) => `<h3>${esc(f.q)}</h3><p>${esc(f.a)}</p>`)
      .join('')
    const cityLinks = indexedCities
      .filter((c) => c.slug !== city.slug)
      .map((c) => `<li><a href="/electricien/${c.slug}">Électricien à ${esc(c.name)}</a></li>`)
      .join('')

    const bodyHtml = shellLayout(`
<h1>Électricien à ${esc(city.name)} (${esc(city.postalCode)})</h1>
<p>Services électriques professionnels à ${esc(city.name)} (${esc(city.postalCode)}) et dans l'Oise.</p>
<h2>Électricien professionnel à ${esc(city.name)}</h2>
<p>${esc(city.description)}</p>
<p>RPLB Électricité intervient à ${esc(city.name)} et dans un rayon de 30 km autour de Longueil-Sainte-Marie. Que vous soyez particulier ou professionnel, nous vous proposons des services électriques de qualité pour tous vos besoins : dépannage urgent, installation neuve, rénovation, domotique, climatisation, alarme et vidéosurveillance, ou encore installation de borne de recharge pour véhicule électrique.</p>
<h2>Pourquoi choisir RPLB Électricité à ${esc(city.name)} ?</h2>
<ul>
<li>Intervention rapide, du lundi au vendredi de 8h à 18h.</li>
<li>Artisan certifié Qualifelec et RGE, assurance décennale, travaux conformes à la norme NF C 15-100.</li>
<li>Plus de 25 ans d'expérience en électricité résidentielle et tertiaire.</li>
</ul>
<h2>Questions fréquentes — Électricien à ${esc(city.name)}</h2>
${faqHtml}${servicesBlock(`Nos services à ${city.name}`)}
<h2>Nous intervenons aussi dans ces communes</h2>
<ul>${cityLinks}</ul>`)

    const jsonLd = [
      organizationSchema(),
      breadcrumbSchema([
        { name: 'Accueil', url: `${SITE}/` },
        { name: `Électricien ${city.name}`, url: `${SITE}/electricien/${city.slug}` },
      ]),
      {
        '@context': 'https://schema.org',
        '@type': 'Service',
        '@id': `${SITE}/electricien/${city.slug}#service`,
        name: `Électricien à ${city.name} (${city.postalCode})`,
        serviceType: "Travaux d'électricité",
        description,
        provider: { '@id': `${SITE}#organization` },
        url: `${SITE}/electricien/${city.slug}`,
        areaServed: { '@type': 'City', name: city.name },
      },
      {
        '@context': 'https://schema.org',
        '@type': 'FAQPage',
        mainEntity: faq.map((f) => ({
          '@type': 'Question',
          name: f.q,
          acceptedAnswer: { '@type': 'Answer', text: f.a },
        })),
      },
    ]

    writePage(
      `/electricien/${city.slug}`,
      renderPage(template, {
        path: `/electricien/${city.slug}`,
        title,
        description,
        keywords,
        noindex,
        bodyHtml,
        jsonLd,
      })
    )
    count++
  }

  // --- Services et articles (contenu Supabase) ------------------------------
  for (const s of services) {
    if (!s.slug) continue
    const title = `${s.title || s.slug} dans l'Oise | ${SITE_NAME}`
    // Même source que ServiceDetail.tsx (champ `description`, plus riche que
    // `short_description`) : sinon le JS remplace la description au chargement.
    const fullText =
      s.description || s.short_description || `${s.title || s.slug} par RPLB Électricité, artisan électricien dans l'Oise. Devis gratuit.`
    const description = metaDescription(fullText)
    // Miroir de ServiceDetail.tsx : sous-titre, tarif, image, description,
    // sections, liens et FAQ propres au service (src/data/servicesContent.ts).
    const { sections, faq, links } = getServiceContent(s.slug)
    const L = serviceDetailLabels
    const sectionsHtml = sections
      .map(
        (sec) =>
          `<h2>${esc(sec.heading)}</h2>` +
          (sec.paragraphs || []).map((p) => `<p>${esc(p)}</p>`).join('') +
          (sec.items ? `<ul>${sec.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : '')
      )
      .join('\n')
    const features = Array.isArray(s.features) ? s.features : []
    const featuresHtml = features.length
      ? `\n<h2>${esc(L.featuresHeading)}</h2>\n<ul>${features.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>`
      : ''
    const linksHtml =
      links && links.length
        ? `\n<h2>${esc(L.linksHeading)}</h2>\n<ul>${links
            .map((l) => `<li><a href="${esc(l.path)}">${esc(l.label)}</a></li>`)
            .join('')}</ul>`
        : ''
    const faqHtml = faq.map((f) => `<h3>${esc(f.q)}</h3><p>${esc(f.a)}</p>`).join('')
    const bodyHtml = shellLayout(`
<h1>${esc(s.title || s.slug)}</h1>
<p>${esc(L.subtitle)}</p>${s.price_info ? `\n<p>${esc(servicePriceLabel(s.price_info))}</p>` : ''}
${img(s.image, s.title || s.slug)}
<p>${esc(fullText)}</p>
${sectionsHtml}${featuresHtml}${linksHtml}
<h2>${esc(L.faqHeading)}</h2>
${faqHtml}
<h2>${esc(L.ctaHeading)}</h2>
<p>${esc(L.ctaText)} : <a href="/contact">${esc(L.ctaButton)}</a></p>${servicesBlock('Nos autres services', s.slug)}${zonesBlock("Nos zones d'intervention")}
<p><a href="/services">Voir tous nos services</a></p>`)
    writePage(
      `/services/${s.slug}`,
      renderPage(template, {
        path: `/services/${s.slug}`,
        title,
        description,
        noindex: false,
        bodyHtml,
        jsonLd: [
          organizationSchema(),
          // Miroir du fil d'Ariane émis par ServiceDetail.tsx.
          breadcrumbSchema([
            { name: 'Accueil', url: `${SITE}/` },
            { name: 'Services', url: `${SITE}/services` },
            { name: s.title || s.slug, url: `${SITE}/services/${s.slug}` },
          ]),
          {
            '@context': 'https://schema.org',
            '@type': 'Service',
            '@id': `${SITE}/services/${s.slug}#service`,
            name: s.title || s.slug,
            description,
            provider: { '@id': `${SITE}#organization` },
            url: `${SITE}/services/${s.slug}`,
            areaServed: { '@type': 'State', name: 'Oise' },
          },
          {
            '@context': 'https://schema.org',
            '@type': 'FAQPage',
            mainEntity: faq.map((f) => ({
              '@type': 'Question',
              name: f.q,
              acceptedAnswer: { '@type': 'Answer', text: f.a },
            })),
          },
        ],
      })
    )
    count++
  }

  // Même rendu markdown que ArticleDetail.tsx.
  const { renderMarkdown } = await loadDataModule('src/lib/markdown.ts')

  for (const a of articles) {
    if (!a.slug) continue
    const title = a.seo_title || `${a.title || a.slug} | ${SITE_NAME}`
    const description =
      a.seo_description || a.excerpt || `${a.title || a.slug} — conseils de RPLB Électricité, électricien dans l'Oise.`
    const bodyHtml = shellLayout(`
<h1>${esc(a.title || a.slug)}</h1>
${img(a.featured_image, a.title || a.slug)}
${a.content ? renderMarkdown(a.content, { dropLeadingH1: true }) : `<p>${esc(description)}</p>`}${zonesBlock("Nos zones d'intervention")}
<p><a href="/blog">Retour au blog</a></p>`)
    writePage(
      `/blog/${a.slug}`,
      renderPage(template, {
        path: `/blog/${a.slug}`,
        title,
        description,
        noindex: false,
        bodyHtml,
        // Miroir des schémas émis par ArticleDetail.tsx via <SEO type="article">
        // (BreadcrumbList + Article), absents du HTML brut jusqu'ici.
        jsonLd: [
          organizationSchema(),
          breadcrumbSchema([
            { name: 'Accueil', url: `${SITE}/` },
            { name: 'Blog', url: `${SITE}/blog` },
            { name: a.title || a.slug, url: `${SITE}/blog/${a.slug}` },
          ]),
          ...(a.published_at
            ? [
                {
                  '@context': 'https://schema.org',
                  '@type': 'Article',
                  headline: a.title || a.slug,
                  description,
                  image: a.featured_image || BRAND_IMAGE,
                  datePublished: a.published_at,
                  dateModified: a.updated_at || a.published_at,
                  mainEntityOfPage: `${SITE}/blog/${a.slug}`,
                  author: { '@type': 'Person', name: a.author || SITE_NAME },
                  publisher: {
                    '@type': 'Organization',
                    name: SITE_NAME,
                    logo: { '@type': 'ImageObject', url: BRAND_IMAGE },
                  },
                },
              ]
            : []),
        ],
      })
    )
    count++
  }

  // --- Page 404 --------------------------------------------------------------
  // Vercel sert `dist/404.html` avec le statut 404 pour toute adresse sans
  // fichier. Miroir de src/pages/NotFound.tsx (textes dans pagesContent.ts).
  {
    const n = content.notFoundPage
    const bodyHtml = shellLayout(`
<p>Erreur 404</p>
<h1>${esc(n.h1)}</h1>
<p>${esc(n.text)}</p>
<ul>${n.links.map((l) => `<li><a href="${esc(l.path)}">${esc(l.label)}</a></li>`).join('')}</ul>
<p>${esc(n.callLead)} <a href="${telHref(PHONE)}">${esc(PHONE)}</a></p>`)
    writeFileSync(
      join(DIST, '404.html'),
      renderPage(template, {
        path: '/404',
        title: `${n.title} | ${SITE_NAME}`,
        description: n.text,
        noindex: true,
        noCanonical: true,
        bodyHtml,
        jsonLd: [],
      }),
      'utf8'
    )
  }

  // --- Contrôle : chaque route attendue a son fichier ------------------------
  // Sans repli SPA, une URL du sitemap ou un lien interne sans fichier pré-rendu
  // répondrait 404. Bloquant en production, simple avertissement ailleurs (les
  // builds Preview n'ont pas les variables Supabase).
  {
    const redirects = new Set(
      (JSON.parse(readFileSync('vercel.json', 'utf8')).redirects || []).map((r) => r.source)
    )
    const hasFile = (path) => {
      const clean = path.split('#')[0].split('?')[0].replace(/(.)\/$/, '$1')
      if (!clean || redirects.has(clean)) return true
      // Fichier statique (favicon, sitemap…) ou route pré-rendue.
      const direct = join(DIST, clean)
      return (existsSync(direct) && statSync(direct).isFile()) || existsSync(routeFile(clean))
    }
    const missing = new Map()
    const note = (path, from) => {
      if (!hasFile(path)) missing.set(path, from)
    }

    const sitemapPath = join(DIST, 'sitemap.xml')
    if (existsSync(sitemapPath)) {
      for (const m of readFileSync(sitemapPath, 'utf8').matchAll(/<loc>([^<]+)<\/loc>/g)) {
        note(new URL(m[1]).pathname, 'sitemap.xml')
      }
    }
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name !== 'assets') walk(full)
        } else if (entry.name.endsWith('.html')) {
          for (const m of readFileSync(full, 'utf8').matchAll(/<a\s[^>]*href="(\/[^"]*)"/g)) {
            note(m[1], full)
          }
        }
      }
    }
    walk(DIST)

    if (missing.size) {
      const list = [...missing].map(([path, from]) => `  ${path}  (cité par ${from})`).join('\n')
      const msg = `${missing.size} route(s) sans fichier pré-rendu, donc en 404 :\n${list}`
      if (STRICT) throw new Error(msg)
      console.warn(`⚠️  ${msg}`)
    }
  }

  console.log(`✅ Pré-rendu : ${count} page(s) HTML + 404.html écrites dans ${DIST}/`)
}

main().catch((e) => {
  console.error('❌ Pré-rendu échoué :', e.message)
  process.exit(1)
})
