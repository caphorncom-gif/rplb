-- Suppression des politiques « Admin tout accès » (RPLB, projet hgcpddzpqzfxrvfipsii)
-- Elles donnaient tous les droits à n'importe quel compte Supabase Auth connecté
-- (auth.role() = 'authenticated'). Il n'existe aucun compte Auth, aucun écran
-- d'administration dans le site, et depuis la migration 20261129120000 le rôle
-- authenticated n'a plus que SELECT : ces politiques ne servaient à rien.
-- Le back-office reste le tableau de bord Supabase (postgres / service_role),
-- qui passe outre la RLS.
-- Les politiques de lecture publique ne bougent pas.

begin;

drop policy if exists "Admin tout accès articles"     on public.articles;
drop policy if exists "Admin tout accès pages"        on public.pages;
drop policy if exists "Admin tout accès realisations" on public.realisations;
drop policy if exists "Admin tout accès services"     on public.services;
drop policy if exists "Admin tout accès testimonials" on public.testimonials;
-- admin_users : RLS active, plus aucune politique ni aucun droit pour le public.
drop policy if exists "Admin accès admin_users"       on public.admin_users;

commit;
