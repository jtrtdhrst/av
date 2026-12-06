# Discord OAuth2 — konfiguracja

Aplikacja używa **Authorization Code Grant** i dwóch scope'ów:

```text
identify guilds.members.read
```

**Logowanie** sprawdza rolę tokenem zalogowanego użytkownika (scope `guilds.members.read`), ale rola Alpha jest tylko jedną ze ścieżek dostępu do panelu: alternatywą jest aktywny entitlement Akademii. **Cykliczna weryfikacja co 5 minut** używa bota (`DISCORD_BOT_TOKEN`) i endpointu pojedynczego członka — bez połączenia Gateway. Materiały Akademii czyta osobna integracja REST ograniczona do stałej allowlisty i wymaga `Message Content` dla pól treści.

```text
GET https://discord.com/api/v10/users/@me/guilds/{DISCORD_GUILD_ID}/member
Authorization: Bearer <access_token>

GET https://discord.com/api/v10/guilds/{DISCORD_GUILD_ID}/members/{user_id}
Authorization: Bot <DISCORD_BOT_TOKEN>
```

Szczegóły przepływu: [DOCUMENTATION.md §4](../DOCUMENTATION.md#4-uwierzytelnianie-sesje-i-csrf) i [§7](../DOCUMENTATION.md#7-discord-scheduled-events--pełny-przepływ).

## 1. Discord Developer Portal

1. <https://discord.com/developers/applications> → New Application.
2. OAuth2 → Client ID → `DISCORD_CLIENT_ID`.
3. OAuth2 → Client Secret → `DISCORD_CLIENT_SECRET`.
4. OAuth2 → Redirects → dodaj dokładnie oba adresy:

   ```text
   https://alphavault.pl/auth/discord/callback
   https://mcp.alphavault.pl/oauth/discord/callback
   ```

   Drugi adres jest wymagany przez logowanie MCP. Bez niego Discord kończy logowanie błędem `invalid redirect_uri`, a `mcp.alphavault.pl` nie może utworzyć sesji.

5. Zapisz.

Stan redirect URI i sekretu klienta sprawdza workflow `Discord OAuth preflight` (`.github/workflows/discord-oauth-preflight.yml`): codziennie o 05:17 UTC i ręcznie przez `workflow_dispatch`. Workflow czyta `GET /applications/@me` i nie wypisuje sekretów. Czerwony run oznacza brak wpisu w Discord Developer Portal albo zły `DISCORD_CLIENT_SECRET`.

Nie dodawaj scope'ów OAuth `email`, `guilds`, `messages` ani uprawnień do wysyłania wiadomości. Odczyt materiałów korzysta z tokenu bota i REST, nie z OAuth `messages`.

## 2. Serwer i rola

- `DISCORD_GUILD_ID`: PPM na serwerze Alpha Moves → Copy Server ID.
- `DISCORD_REQUIRED_ROLE_ID`: ID roli community/Alpha używanej przez logowanie aplikacji.
- `DISCORD_VAULT_ACCESS_ROLE_ID`: ID zaakceptowanej roli Vault; domyślnie `1579120001934172300`. Writer roli obsługuje tylko to stałe ID, więc samo nadpisanie konfiguracji nie zmienia roli, którą może modyfikować.
- Model dostępu produktu obejmuje zaakceptowaną rolę community/Alpha lub Vault albo aktywny entitlement Akademii: konto nie-demo, plan `full`, `accessUntil=null` albo aktywne do końca dnia UTC. Entitlement jest niezależny od roli.

Backend **fail closed** dla ścieżki roli: logowanie i recheck porównują role członka z skonfigurowanymi identyfikatorami community/Alpha i Vault; brak konfiguracji nie potwierdza roli. Aktywny entitlement Akademii pozostaje niezależną ścieżką dostępu do panelu.

### 2a. Aktywacja i operacje roli Vault

`GET /auth/discord?activate=cs_live_...` rozpoczyna OAuth z identyfikatorem sesji Stripe, który musi pasować do wzorca `cs_live_[A-Za-z0-9]{12,180}`. Callback tworzy jednorazowy claim powiązany z Discord ID i checkout session; przechowuje hash claimu i przekazuje claim do zewnętrznego webhooka. Ta ścieżka nie tworzy sesji panelu ani sama nie nadaje roli.

Poniższe trasy są implementowane przez router PHP AlphaVault i opisane w [OpenAPI](openapi.yaml):

| Endpoint | Uwierzytelnienie i działanie | Odpowiedzi |
| --- | --- | --- |
| `POST /api/vault/claim/consume` | JSON `{ "claim": "..." }`; jednorazowy opaque claim (40–90 znaków) | `200` z `checkoutSessionId` i `discordUserId`; `403 invalid_claim` dla claimu nieprawidłowego, wygasłego lub użytego |
| `POST /api/vault/role/execute` | `Authorization: Bearer <JWT>`; RS256, krótki TTL, uprawnienie ograniczone do stałej roli Vault | `200`; `403 invalid_role_authorization`; `409 role_command_replay` lub `member_not_joined`; `502` przy błędzie mutacji albo weryfikacji |

Zewnętrzna automatyzacja musi niezależnie zweryfikować status Stripe. Dostępność i konfiguracja n8n/Stripe ani gotowość workflow nie zostały potwierdzone. Writer używa tokenu bota i wymaga `Manage Roles`, co koliduje z ograniczeniem `View Channels`-only; nie zmieniaj uprawnień bota w ramach tej dokumentacji.

## 3. Bot do wydarzeń i weryfikacji roli

Bot jest potrzebny do:

- `GET /guilds/{guild.id}/scheduled-events?with_user_count=true`,
- `GET /guilds/{guild.id}/members/{user_id}` — pojedynczy członek, bez intencji `GUILD_MEMBERS`.

1. Discord Developer Portal → Bot → Add Bot.
2. Skopiuj token → `DISCORD_BOT_TOKEN` (GitHub secret / ukryty `.app`).
3. Dla synchronizacji wydarzeń/rechecku nie przyznawaj Manage Events ani Administratora. Osobny Vault role writer wymaga `Manage Roles`; to nierozwiązany konflikt z przyjętą polityką `View Channels`-only.
4. Nie otwieraj połączenia Gateway. Jedynym zatwierdzonym wyjątkiem od braku uprzywilejowanych intencji jest `Message Content` potrzebne REST do zwracania treści wiadomości Akademii; włącz tylko ten przełącznik, jeśli wymaga go aplikacja.
5. Dodaj bota na serwer Alpha Moves.

Synchronizacja i recheck roli są uruchamiane przez LH Cron co 5 minut (`cron/sync-discord-events.sh`). Jeśli token jest nieprawidłowy, wydarzenia w panelu pozostają ostatnim poprawnym zestawem, a `discord_sync_state.last_status=error`; recheck zapisuje `role_check_status=error` i nie odbiera dostępu.

### 3a. Materiały Akademii — REST tylko do allowlisty

Właściciel zatwierdził read-only import dokładnie 13 kanałów serwera `1186734786388176916`. Nie wyszukuj ani nie pobieraj wiadomości z innych kanałów.

Pierwszych 11 kanałów musi należeć do kategorii `1186777064494338068`. Przed pobraniem historii sprawdź każdy z nich osobnym `GET /channels/{channel_id}` i wymagaj zgodnego `guild_id` oraz `parent_id`. Nie używaj `GET /guilds/{guild_id}/channels` ani nie rozszerzaj listy.

| ID kanału | Nazwa | Filtr |
| --- | --- | --- |
| `1499560912611446784` | Materiały Forex | Forex |
| `1499560977849384991` | Materiały Krypto | Krypto |
| `1186973732925874217` | Nagrania | Nagrania |
| `1186976565909794906` | Kalkulator | Narzędzia |
| `1186978545902309456` | Przydatne strony | Narzędzia |
| `1186979958187368468` | Dziennik tradingowy | Narzędzia |
| `1499561028646600878` | Bootcamp Forex | Forex |
| `1500905675960750151` | Bootcamp Krypto | Krypto |
| `1501626207207292968` | Nagrania Mental | Mental |
| `1542258755390152794` | Bonusowe wideo | Dodatkowe |
| `1548026950961074216` | Nagrania Akademii | Nagrania |

Te dwa wymagane kanały sprawdzaj niezależnie od ich kategorii:

| ID kanału | Nazwa | Filtr |
| --- | --- | --- |
| `1499558305888997568` | Trade Recaps | Trade Recaps |
| `1566742784596250624` | Poranne odprawy | Poranne odprawy |

Bot potrzebuje `View Channel` i `Read Message History` wyłącznie w powyższych kanałach. REST wiadomości wymaga włączenia uprzywilejowanego `Message Content` w Developer Portal, aby Discord zwracał `content`, embeds i attachments; sam przełącznik nie otwiera połączenia Gateway. Nie włączaj innych intentów, nie przyznawaj Administratora ani uprawnień do wysyłania. OAuth nadal używa wyłącznie `identify guilds.members.read`.

Synchronizacja korzysta z istniejącego LH Cron co 5 minut. Niezweryfikowana kategoria, brak dostępu lub brak potwierdzonego odczytu treści oznacza błąd kanału — nigdy sukces z pustą listą. Błąd jednego kanału nie może wyczyścić danych pozostałych. API materiałów wymaga zalogowanej sesji i pełnego dostępu do Akademii (`plan=full`); nie zwraca surowych payloadów ani adresów CDN/załączników. Link materiału jest budowany wyłącznie jako `https://discord.com/channels/{guild_id}/{channel_id}/{message_id}`.

Grupowanie wiadomości jest deterministyczne i nie używa AI. Jawna referencja Discord ma pierwszeństwo; w pozostałych przypadkach podpis nagrania można połączyć tylko z bezpośrednio poprzedzającym materiałem tego samego autora i kanału w tym samym dniu `Europe/Warsaw`. Przy niejawnym łączeniu opisu tekstowego z późniejszym podpisem oba wpisy muszą współdzielić wyróżniający identyfikator tematu zapisany wielkimi literami (np. ticker/skrócona nazwa) lub token alfanumeryczny; zwykłe słowa pisane małymi literami nie wystarczą. Bez dopasowania wpisy pozostają osobno. Opisujący wpis może zawierać wykres, jeśli zawiera objaśniający tekst. W `Trade Recaps` obowiązuje konfigurowalne okno, początkowo maksymalnie 30 minut. Niejednoznaczne lub niezależne wiadomości pozostają osobnymi materiałami. Tytułem jest pierwsza niepusta linia, a opisem wyłącznie pozostała treść. Po imporcie kolejnej strony, edycji lub usunięciu synchronizacja ponownie indeksuje cały dotknięty dzień, dlatego pary nie zależą od granic stron ani kolejności kolejnych synchronizacji.

### 3b. Cykliczna weryfikacja roli (co 5 min)

`bin/check-discord-roles.php` bierze aktywne sesje, których `users.role_checked_at` jest starsze niż `DISCORD_ROLE_RECHECK_SECONDS` (minimum 300 s), i botem porównuje role członka z skonfigurowanymi ID community/Alpha lub Vault.

| Wynik Discord | Akcja |
| --- | --- |
| rola obecna | `role_verified=1`, `role_check_status=ok`, sesja zostaje |
| brak roli / 404 | Z aktywnym entitlementem: `role_verified=0`, `role_check_status=missing`, sesja zostaje. Bez entitlementu: wszystkie sesje są usuwane, `access.role_revoked` |
| 429 po 3 próbach / 5xx / timeout | `role_check_status=error`, sesja i wcześniejszy stan weryfikacji roli zostają |

`role_check_state` trzyma blokadę cronu i liczniki. Stan widać w `/api/health.roleRecheck`. Frontend co 5 minut sprawdza `/api/me`; `roleVerified=false` samo nie blokuje panelu. Bramka pojawia się dopiero, gdy brak także aktywnego entitlementu Akademii. Chronione API biznesowe przy braku obu warunków zwraca `403 access_denied`.

## 4. Sekrety

W GitHub Actions:

```text
DISCORD_CLIENT_ID
DISCORD_CLIENT_SECRET
DISCORD_REDIRECT_URI=https://alphavault.pl/auth/discord/callback
DISCORD_GUILD_ID
DISCORD_REQUIRED_ROLE_ID
DISCORD_VAULT_ACCESS_ROLE_ID (opcjonalne ustawienie konfiguracyjne; domyślnie 1579120001934172300)
DISCORD_BOT_TOKEN
ADMIN_DISCORD_IDS
```

Wartości nie są zapisywane w repo ani wysyłane do przeglądarki. `config.json` jest generowany na serwerze w ukrytym `.app`, zablokowanym przez `.htaccess`.

`DISCORD_VAULT_ACCESS_ROLE_ID` jest opcjonalnym ustawieniem konfiguracyjnym, a nie sekretem. Domyślne i obsługiwane przez role writer ID to `1579120001934172300`; zmiana samej wartości nie zmienia stałego ograniczenia writer'a.

## 5. Przepływ

1. `GET /auth/discord?remember=1` tworzy `state` w `oauth_states` i cookie `av_oauth`; opcjonalne `activate=cs_live_[A-Za-z0-9]{12,180}` rozpoczyna przepływ jednorazowego claimu Vault.
2. Redirect do `https://discord.com/api/oauth2/authorize` ze scope'ami `identify guilds.members.read`.
3. `GET /auth/discord/callback` weryfikuje `state` (DB + cookie).
4. Wymiana `code` na token.
5. `GET /users/@me` → profil.
6. `GET /users/@me/guilds/{guild}/member` → role.
7. Serwer ocenia dostęp do panelu: zweryfikowana rola community/Alpha lub Vault **albo** aktywny entitlement Akademii (konto nie-demo, plan `full`, `accessUntil=null` albo aktywne do końca dnia UTC). Brak wszystkich warunków → callback logowania pokazuje stronę odmowy HTTP 403. Gdy potwierdzone `missing`/`not_member` odmawia logowania istniejącemu użytkownikowi bez entitlementu, jego dotychczasowe sesje są unieważniane transakcyjnie przed odpowiedzią; nie trzeba czekać na cron.
8. Brak zaakceptowanej roli nie blokuje konta z entitlementem. Chwilowy błąd Discord → 503 dla konta bez wcześniejszego potwierdzenia roli i bez aktywnego entitlementu; wcześniej zweryfikowana rola zachowuje grace, a entitlement działa niezależnie od lookupu.
9. Sukces → `users` upsert, sesja w MySQL, cookie `av_session`, redirect `/#/pulpit`.
10. Cron co 5 min sprawdza aktywne sesje botem. Przy aktywnym entitlementcie brak roli blokuje wyłącznie API biznesowe; bez entitlementu obecny recheck usuwa sesję. Eksport i usuwanie danych wymagają wyłącznie aktywnej sesji, więc po jej unieważnieniu nie są dostępne.

## 6. Test ręczny

1. Otwórz CTA do panelu: `https://alphavault.pl/#/pulpit` (to nie checkout).
2. Kliknij **Zaloguj przez Discord**.
3. Konto z rolą `DISCORD_REQUIRED_ROLE_ID` albo `DISCORD_VAULT_ACCESS_ROLE_ID`, ale bez entitlementu Akademii → sprawdź ścieżkę roli; `/api/academy/materials` zwraca `403 forbidden`.
4. Konto bez roli i z aktywnym entitlementem (nie-demo, `full`, `accessUntil=null`) → panel i materiały Akademii dostępne.
5. Powtórz entitlement z `accessUntil` ustawionym na bieżącą datę UTC: dostęp pozostaje do końca tego dnia UTC.
6. Konto bez roli i bez entitlementu → panel zablokowany; chronione API biznesowe zwraca `403 access_denied`. Przy istniejącym koncie i potwierdzonym `missing`/`not_member` callback logowania od razu unieważnia stare sesje.
7. Zdejmij rolę z konta mającego aktywny entitlement i odczekaj do 5 min → panel pozostaje dostępny.
8. Zdejmij rolę z konta bez entitlementu i odczekaj do 5 min → obecny recheck unieważnia sesję; eksport i usuwanie wymagają wtedy ponownego zalogowania, które jest odrzucane do czasu przywrócenia roli lub entitlementu.

Logowanie Discord wymaga interaktywnego udziału użytkownika. CI testuje `RoleGuard` i cron na mocku Discord, ale nie wykonuje interaktywnego OAuth ani rzeczywistej walidacji Stripe przez n8n. Obecność testów mockowych nie potwierdza produkcyjnej gotowości zewnętrznej automatyzacji.

**Stan 2026-11-12:** historycznie potwierdzono — konto z rolą Alpha dostało sesję, konto bez roli otrzymało 403. Test odbył się przed regułą alternatywnego entitlementu i nie potwierdza obecnej macierzy dostępu; wymaga ponownej weryfikacji z kontami z entitlementem i bez niego.

## 7. Typowe błędy

| Objaw | Przyczyna | Rozwiązanie |
| --- | --- | --- |
| `invalid_redirect_uri` | URL w panelu ≠ `DISCORD_REDIRECT_URI` | ustaw identyczny URL |
| `invalid_client` | zły Client Secret | reset secret i aktualizacja GitHub secret |
| 403 `access_denied` | brak zaakceptowanej roli i aktywnego entitlementu Akademii | sprawdź rolę community/Alpha, status obsługi roli Vault albo entitlement; demo-modal nie aktywuje dostępu |
| 403 `forbidden` na `/api/academy/materials` | panel jest dostępny, ale brakuje entitlementu Akademii | aktywny, nie-demo plan `full` |
| brak potwierdzenia roli | brak Guild ID / Role ID | ustaw sekrety, jeśli używana ma być ścieżka roli; entitlement pozostaje niezależny |
| 503 „Nie udało się sprawdzić roli” | Discord 429/5xx, konto nigdy niezweryfikowane | ponów logowanie za chwilę |
| `roleRecheck.status=error` | bot nie widzi członka lub token jest zły | sprawdź bota, `DISCORD_BOT_TOKEN`, uprawnienia |
| 400 „Sesja logowania wygasła” | >10 min lub zły state | odśwież stronę |
| brak cookie | inny origin/HTTPS | `APP_URL` musi być `https://alphavault.pl` |


## 8. Linki wydarzeń

Każde wydarzenie zwracane przez `/api/events` ma pole `url` w formacie:

```
https://discord.com/events/{guild_id}/{event_id}
```

`url` powstaje wyłącznie z numerycznych identyfikatorów Snowflake. Przycisk `Dołącz` w Akademii jest linkiem `<a target="_blank" rel="noopener">` do tego adresu — nie otwiera modala ani `discord.com/app`. Gdy wydarzenia brak, karta live i link są ukryte.


## Native Alpha Vault bot — paid Stripe role commands

The existing AlphaVault bot is the only writer for role `Alpha Vault (dostęp)` (ID `1579120001934172300`). n8n sends short-lived, signed RS256 JWTs to `POST /api/vault/role/execute`; the Discord bot token never leaves AlphaVault hosting. The JWT credential's private key is stored encrypted in n8n; the PHP backend pins its public key. Authorization requires exact issuer/audience, a live checkout-session ID, the target Discord user, PUT/DELETE only, timestamp limits, and a one-time `jti` replay ledger. The service checks the write with an independent Discord member read-back, and rejects invalid signatures, replays, and failed bot writes.

The n8n workflow is responsible for looking up payment state directly in Stripe and only emits role commands when the actual role differs from the verified subscription entitlement. Purchases completed before Discord guild membership remain `PENDING_JOIN`, are retried every five minutes, and do not grant any role prematurely. Existing community-role access remains intact.
