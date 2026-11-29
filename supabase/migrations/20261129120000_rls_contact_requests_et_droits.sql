-- Sécurité de la base RPLB (projet hgcpddzpqzfxrvfipsii)
-- Alerte Supabase « rls_disabled_in_public » : contact_requests n'avait pas la RLS,
-- donc la clé anon (publique, dans le JS du site) pouvait lire, modifier ou vider
-- les demandes de contact (noms, e-mails, téléphones, adresses).
--
-- Ce que fait le site avec la clé anon :
--   - lecture : services, articles, realisations, testimonials (pages publiques,
--     pré-rendu et sitemap) ;
--   - écriture : un INSERT dans contact_requests (formulaire /contact), sans relire
--     la ligne (Contact.tsx n'appelle plus .select() après l'insert).
-- Le back-office, c'est le tableau de bord Supabase (rôle postgres / service_role),
-- qui passe outre la RLS : il garde tous ses droits.
-- Aucun compte Supabase Auth n'existe (auth.users vide) : le rôle authenticated
-- n'est utilisé par personne et reçoit les mêmes droits que anon.

begin;

-- 1. contact_requests : RLS active, insertion seule pour le public ----------
alter table public.contact_requests enable row level security;

drop policy if exists "Envoi formulaire public" on public.contact_requests;
drop policy if exists "Insertion publique contact" on public.contact_requests;

revoke all on table public.contact_requests from anon, authenticated;
-- Droit d'insertion limité aux colonnes du formulaire : id, is_read, is_archived
-- et created_at prennent leur valeur par défaut, le public ne peut pas les forcer.
grant insert (name, email, phone, address, city, service_type, urgency, message, budget_range)
  on table public.contact_requests to anon, authenticated;

create policy "Formulaire de contact : insertion publique"
  on public.contact_requests
  for insert
  to anon, authenticated
  with check (true);
-- Pas de politique SELECT / UPDATE / DELETE : le public ne lit ni ne modifie rien.

-- 2. Tables de contenu : lecture seule pour le public ------------------------
-- La RLS y était déjà active, mais anon et authenticated avaient tous les droits
-- SQL (INSERT, UPDATE, DELETE, TRUNCATE…). On ne laisse que la lecture.
revoke all on table
  public.articles,
  public.certifications,
  public.media,
  public.pages,
  public.realisations,
  public.services,
  public.site_settings,
  public.testimonials,
  public.urgent_numbers
from anon, authenticated;

grant select on table
  public.articles,
  public.certifications,
  public.media,
  public.pages,
  public.realisations,
  public.services,
  public.site_settings,
  public.testimonials,
  public.urgent_numbers
to anon, authenticated;

-- 3. admin_users : rien pour le public (table vide, inutilisée par le site) --
revoke all on table public.admin_users from anon, authenticated;

commit;
