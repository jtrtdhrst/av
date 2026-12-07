# Alpha Vault

Prywatna strefa tradera Alpha Moves. Produkcja: <https://alphavault.pl>. Repozytorium: <https://github.com/miloszspyrka-code/av> (publiczne).

Aplikacja działa na hostingu współdzielonym LH.pl:

- frontend: dotychczasowy HTML/CSS/JS (`public/`),
- backend: PHP 8.3 (`app/`),
- baza: MySQL/MariaDB,
- logowanie: Discord OAuth2 (`identify guilds.members.read`),
- sesje: token w cookie HttpOnly + hash w MySQL,
- prop challenge: szablony FTMO i innych firm, limity, alerty i statystyki per challenge ([docs/PROP.md](docs/PROP.md)),
- wdrożenia: GitHub Actions → SSH → `alphavault.pl` (bez lokalnego deployu).

Node.js 24 jest używany tylko lokalnie i w CI do testów Playwright. Na serwerze produkcyjnym nie działa proces Node.

## Dokumentacja

- [PRD.md](PRD.md) — wymagania produktowe, FR-xx, kryteria akceptacji.
- [DOCUMENTATION.md](DOCUMENTATION.md) — jak działa aplikacja, punkty styku P1–P14.
- [AGENTS.md](AGENTS.md) — kontrakt agenta AV-engineer.
- [docs/README.md](docs/README.md) — indeks dokumentacji technicznej.

## Struktura

```text
public/            # document root: index.php, index.html, js/, docs/
app/               # PHP: Config, Db, Auth, Discord, DiscordEvents, routes
bin/               # sync-discord-events.php (LH Cron)
config/            # przykładowe reguły klasyfikacji wydarzeń
db/                # schema.sql, demo-state.json, migrations
tests/             # API, UI, empty-state, Discord, dokumentacja
docs/              # dokumentacja techniczna
legacy/            # poprzedni backend Express (referencja, nie jest wdrażany)
scripts/           # deploy produkcyjny i generator dokumentacji
.github/workflows/ # CI i deployment
```

## Development lokalny

**Weryfikacja i wdrożenie idą wyłącznie przez GitHub Actions.** AV-engineer nie uruchamia lokalnie testów, serwera PHP, MySQL ani Playwright. Poniższe nazwy opisują suite i ich zakres; AV-engineer nie wykonuje tych poleceń lokalnie, a dowodem jest wynik CI.

Wymagania: PHP 8.3 z `pdo_mysql`, `curl`, `mbstring`; MySQL 8.x/MariaDB; Node.js 24 do testów.

```powershell
Copy-Item tests/config.test.example.json tests/config.test.json
# uzupełnij DB_* w tests/config.test.json (lokalne dane, plik jest ignorowany)

$env:ALPHA_VAULT_CONFIG = "tests/config.test.json"
php app/db/migrate.php
php -S 127.0.0.1:4173 -t public public/router.php

npm ci
npm test                 # API: SL/source także przez kosz, data/closedAt, legacy close, panel access/Oura/MCP, export i session-only state reset z fixture cleanup; account delete bez E2E
npm run test:prop        # silnik prop challenge: 27 scenariuszy
npm run test:router      # adresy podstron (hash routing): 18 scenariuszy
npm run test:ui          # UI: oferta „Uzyskaj dostęp”, Akademia 250 USD/mies. pod `alphamoves.pl`, Alpha Vault 49 USD/mies. przez Stripe po 3 potwierdzeniach; usunięty przycisk podglądu demo (bez wykonywania płatności w testach); Akademia bez karty konsultacji (live pełnej szerokości), utrata entitlementu ukrywa Akademię i czyści stare materiały, rola bez entitlementu zachowuje skrót live/konsultacji, materiały Akademii pozostają zablokowane; skrót pulpitu zachowuje wydarzenie, przypomnienia, rezerwację i Dziennik; wiele planów oraz kosz/przywracanie, statusy realizacji i ochrona szkicu przed renderem w tle, własny procent częściowego TP z powrotem do 100%, auto SL/TP bez notowań, konta i wpłaty przez UI z odrzuceniem duplikatu nazwy, 4 wydarzenia w miesiącu, linked/manual saldo kalkulatora, sizing oracle, puste Daily Risk, granice 7/30/90/All, mobile smoke 390×844 (pulpit/kalkulator/statystyki), wymagany SL, API round-trip i fixture cleanup; a11y: inert logowania, modalny dialog `#roleGate` z dostępną nazwą, linki eksportu ukryte bez sesji, klawiatura i ARIA przełączników/chipów/oceny/checklisty, wiersz dziennika Enterem, Escape tylko wierzchniego modala, toast live region, brak fikcyjnych nagrań, materiały Discord w „Ostatnich nagraniach” z linkiem do wiadomości, błąd MCP bez pustego stanu, etykiety i waluta kalkulatora
npm run test:tax         # PIT-38: 8 scenariuszy (MySQL + UI)
npm run test:isolation   # izolacja użytkowników: 9 scenariuszy
npm run test:pwa         # PWA mobile: manifest, offline shell + fail-closed gate bez autoryzacji serwera, brak przepełnienia 390/1024 px
npm run test:ui:empty    # puste pola, wygasła rezerwacja ukryta i skrót konsultacji bez wydarzenia: 15 scenariuszy
npm run test:events      # Discord DB/sync + DST: 24 scenariusze
npm run test:macro       # makro DB/sync: FF, poprzedni pełny tydzień + TradingView +1…+3 także cold-start, priorytet FF, fallback TV przy błędzie FF, partial/error, retencja, API −14/+35 dni
npm run test:quotes      # notowania rynkowe: 14 scenariuszy
npm run test:demo-state  # daty fixture demo: 15 scenariuszy
npm run test:roles       # rola: login, bezpośredni revoke istniejącej sesji i cron recheck
npm run test:wearables   # urządzenia zdrowotne API + UI: 42 scenariusze
npm run test:mcp          # MCP 3.2: OAuth, 79 narzędzi w jednym zakresie, create→delete→restore (MySQL + PHP)
npm run test:mcp:tools    # MCP: 79/79 wywołań, globalny proposed create i direct create/read/delete/restore, ścisłe daty, no-op bez rewizji, zamrożony snapshot, revision replay i redakcja screenów
npm run test:mcp:write    # MCP: klucze idempotencji 8–120 znaków, stabilne hashe screenów, przygotowany target planu globalnego i ścisła domena dat, legacy close, kosz, precyzja i redakcja
npm run test:mcp:contract # MCP: selektory/statusy i zgodność planów, filtry statystyk oraz checklisty
npm run test:mcp:login    # mock Discord: rola, brak roli, duplikat konta
npm run test:mcp:ui       # panel propozycji: diff, kod do rozmowy, approve, reject, reload
npm run test:mcp:prop     # parytet PHP ↔ JS silnika prop challenge
npm run test:docs        # linki i spójność dokumentacji
```

CI dodatkowo uruchamia `tests/mcp-migration-upgrade.test.php`, który odtwarza upgrade
istniejącego schematu MCP sprzed migracji fingerprintów i sprawdza ponowne wykonanie migracji.
CI uruchamia też `tests/academy-materials.test.php` na izolowanej bazie: allowlista Discord,
backfill z checkpointami, weryfikacja treści, paginacja, audyt, soft delete i redakcja URL-i CDN.
`tests/deploy-mcp-guard.test.mjs` w CI sprawdza, że workflow wdraża wyłącznie SHA
z `main` z udanym CI dla dokładnego commita.

Konfiguracja lokalna może też pochodzić ze zmiennych środowiskowych `APP_URL`, `DB_*`, `DISCORD_*`, `SESSION_SECRET`, `ALLOW_DEMO_LOGIN`. Plik `config.json` jest ignorowany przez Git.

Kanoniczna bramka: PR → `ci.yml` (`PHP + API + UI`) → merge → `deploy-alphavault.yml` → `Verify production E2E`. Szczegóły: [AGENTS.md](AGENTS.md) §6 i [docs/DEPLOY.md](docs/DEPLOY.md).

## Produkcja

- Domena: `https://alphavault.pl`
- Document root: `~/public_html/alphavault.pl`
- Kod aplikacji i `config.json`: `~/public_html/alphavault.pl/.app` (ukryty katalog, deny)
- Deployment: deploy na `main` uruchamia `.github/workflows/deploy-alphavault.yml` dopiero po zielonym CI (`workflow_run`) i przy `DEPLOY_ENABLED=true`.
- CI gate: PR do `main` wymaga zielonego `PHP + API + UI`; branch protection blokuje bezpośredni push, force push i usuwanie gałęzi.
- Environment `alphavault-production` dopuszcza deploy tylko z `main`; merge commit jest wyłączony (squash/rebase).
- Repo jest publiczne; włączone secret scanning, push protection i Dependabot security updates.
- Rollback: workflow z `rollback=true` przywraca ostatni backup z `~/alphavault-backups`.

**Stan 2026-11-12:** produkcja wdrożona, `/api/health` OK (DB + Discord flagi `true`), sync Discord 3/3, `/docs/` 200, **jeden wpis LH Cron `*/5`** (`sync.lastSuccessAt` świeży <10 min, `stale=false`), z niego makro (15 min) i urządzenia (30 min) przez throttle, CI gate `PHP + API + UI` aktywny.

Wymagane sekrety GitHub:

`LH_SSH_HOST`, `LH_SSH_PORT`, `LH_SSH_USER`, `LH_SSH_PRIVATE_KEY`, `LH_SSH_KNOWN_HOSTS`, `LH_DEPLOY_PATH`, `LH_APP_PATH`, `SESSION_SECRET`, `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`, `DISCORD_CLIENT_ID`, `DISCORD_CLIENT_SECRET`, `DISCORD_REDIRECT_URI`, `DISCORD_GUILD_ID`, `DISCORD_BOT_TOKEN`, `ADMIN_DISCORD_IDS`.

`DISCORD_VAULT_ACCESS_ROLE_ID` configures the accepted Vault access role (default and supported role-writer ID: `1579120001934172300`). Changing this value alone does not change the writer’s fixed role-ID guard.

`DISCORD_REQUIRED_ROLE_ID` is only needed when enabling the community/Alpha role path. The defaulted Vault role is non-secret application configuration, not an additional required GitHub secret.

`config.json` jest generowany na serwerze z sekretów podczas deployu, z uprawnieniami `600`, w ukrytym `.app` wewnątrz docrootu (deny w `.htaccess`). Nie ma go w repozytorium.

## Bezpieczeństwo

- brak haseł użytkowników; logowanie wyłącznie Discord OAuth2,
- dostęp do panelu daje zweryfikowana rola community/Alpha (`DISCORD_REQUIRED_ROLE_ID`) lub Vault (`DISCORD_VAULT_ACCESS_ROLE_ID`) **albo** aktywny entitlement Akademii (konto nie-demo, plan `full`, jawne `accessUntil=null` albo aktywne do końca dnia UTC); materiały Akademii nadal wymagają entitlementu,
- CTA do panelu wskazuje dokładnie `https://alphavault.pl/#/pulpit`; to nie checkout. Osobny zakup Alpha Vault kieruje do zweryfikowanego publicznego Stripe Payment Link `https://buy.stripe.com/eVqaEX1Le20vcdLdNQ0kE02` (produkt `prod_VlBlkQuXO133a0`, 49 USD/mies. brutto) dopiero po trzech potwierdzeniach. Podgląd demo jest osobny i nie inicjuje płatności; poprawności rozliczenia i uprawnień po płatności nie dowodzi sam test CTA,
- eksport (`GET /api/me/export`), usunięcie konta (`DELETE /api/account`) i usunięcie stanu (`DELETE /api/state`) wymagają wyłącznie aktywnej sesji, bez dodatkowego uprawnienia panelu,
- cookie `av_session`: HttpOnly, SameSite=Lax, Secure przy HTTPS,
- CSRF: podany `Origin` musi być zgodny z aplikacją; brak nagłówka jest akceptowany, a niezgodny zwraca `403 bad_origin`,
- rate limiting w MySQL,
- CSP, HSTS, `X-Frame-Options: DENY`, `nosniff`,
- `config.json` w ukrytym `.app` (deny), `.env` i klucze w `.gitignore`,
- repo publiczne: secret scanning + push protection; Dependabot security updates.

## Discord Scheduled Events

Harmonogram live'ów i konsultacje są synchronizowane z Discorda przez `bin/sync-discord-events.php` uruchamiany z LH Cron co 5 minut. Skrypt pobiera `GET /guilds/{guild.id}/scheduled-events?with_user_count=true`, zapisuje wydarzenia w `discord_scheduled_events` (UPSERT, soft delete) i aktualizuje `discord_sync_state`.

- kategorie: `live`, `consultation`, `unassigned`;
- ręczne przypisanie event ID ma pierwszeństwo;
- czasy są przechowywane w UTC i prezentowane w `Europe/Warsaw`;
- przy błędzie API ostatni poprawny zestaw wydarzeń pozostaje w bazie;
- panel pobiera dane z `/api/events`, bez odpytywania Discorda przy każdym otwarciu.

Konfiguracja Cron: panel LH → Cron / Harmonogram zadań:
```cron
*/5 * * * * /bin/bash /public_html/alphavault.pl/.app/cron/sync-discord-events.sh
```
Ręcznie: `/usr/bin/php /home/platne/serwer445119/public_html/alphavault.pl/.app/bin/sync-discord-events.php`. Log: `~/public_html/alphavault.pl/.app/logs/discord-sync.log`. Szczegóły: `docs/DEPLOY.md`.

## CI/CD

- `ci.yml`: dokumentacja, PHP lint, MySQL 8.4, migracja, Discord DB/sync, makro z pełnymi tygodniami +1…+3, API e2e, UI e2e (plany, dziennik, konta, PnL i nawigacja makro), empty-state.
- `monitor-production.yml`: co 15 min health + `sync.status`/`stale`.
- `deploy-alphavault.yml`: lint, SSH, backup, rsync, migracja, health check.
- `main` jest chroniony: wymagany PR i check `PHP + API + UI`, linear history, `enforce_admins`, bez force push/delete.
- `DEPLOY_ENABLED=true`; deploy startuje po zielonym CI na `main` (`workflow_run`). Environment `alphavault-production` dopuszcza tylko `main`.
- Deployment nigdy nie dotyka katalogów WordPressa ani innych domen.
- Testy Discord/OAuth w CI używają mocków; interaktywne logowanie Discord i zewnętrzna aktywacja claim/role nie są potwierdzone przez te testy. Szczegóły: [docs/DISCORD.md](docs/DISCORD.md).

## Legacy

`legacy/` zawiera poprzedni backend Express 4 i skrypty lokalnego MySQL. Nie jest częścią produkcyjnego deployu; pozostaje jako referencja migracji.
﻿## Integracje

```powershell
npm run test:integrations
npm run test:ui:integrations
```

Test integracji obejmuje atomowość importu, batch 501 rekordów oraz limity stron i brak kursora OKX. CI generuje `tests/config.integrations.json` z bazowej konfiguracji testowej; lokalny AV-engineer nie uruchamia testów. Test wymaga mocka (`tests/fixtures/mock-providers.php`) i izolowanej bazy CI. Szczegóły: [docs/TESTOWANIE.md](docs/TESTOWANIE.md).
