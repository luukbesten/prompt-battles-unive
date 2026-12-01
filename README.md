# Prompt Arena – installatiehandleiding voor IT

Prompt Arena is een intern webspel voor Univé Noord Nederland. Medewerkers delen er AI-prompts, testen en beoordelen elkaars prompts, doen mee aan een wekelijkse Prompt Battle en bouwen samen een promptbibliotheek op. Het doel is dat het AI-gebruik ook na 31 december 2026 vanzelf blijft doorlopen, zonder projectteam.

## In het kort

| Onderdeel | Keuze |
|---|---|
| Techniek | Eén Node.js-bestand (`server.js`) en één webpagina (`public/index.html`) |
| Afhankelijkheden | Geen. Alleen Node.js 22.5 of nieuwer (ingebouwde http en SQLite) |
| Database | SQLite-bestand `arena.sqlite` in de map `DATA_DIR` |
| Inloggen | Via jullie bestaande SSO, bijv. Microsoft Entra ID. De app heeft zelf geen wachtwoorden |
| Externe verbindingen | Geen. De pagina laadt niets van buiten (ook geen lettertypes of CDN's) |
| Schaal | Ruim voldoende voor enkele honderden spelers en duizenden prompts |

## 1. Inloggen (belangrijkste stap)

De app vertrouwt op een **login-header die een SSO-proxy meestuurt**. Zonder die header geeft elke pagina "Niet ingelogd" (HTTP 401).

**Optie A: Azure App Service met Authentication (Easy Auth). Aanbevolen als jullie Azure gebruiken.**
1. Zet de container of code neer als Azure Web App (Linux, Node 22 of de Dockerfile).
2. Zet onder *Authentication* Microsoft Entra ID aan, met *Require authentication*.
3. Klaar: Easy Auth stuurt `X-MS-CLIENT-PRINCIPAL-NAME` (login) en `X-MS-CLIENT-PRINCIPAL` (naam) mee. Dat zijn de standaardinstellingen van de app.
4. Beperk de toegang eventueel tot een Entra-groep, bijv. alle medewerkers van Noord Nederland.

**Optie B: eigen server achter een reverse proxy** (bijv. oauth2-proxy, nginx met SSO, of een API-gateway).
1. Laat de proxy inloggen via Entra ID en de login doorsturen in een header, bijv. `X-Forwarded-Email`.
2. Zet `AUTH_HEADER_ID` op die header en eventueel `AUTH_HEADER_NAME` op de header met de naam.
3. **Belangrijk:** de app mag alleen via de proxy bereikbaar zijn (luister op 127.0.0.1 of in een afgeschermd netwerk). De proxy moet een header die de gebruiker zelf meestuurt, altijd overschrijven. Anders kan iemand zich als een ander voordoen.

## 2. Installeren

### Met Docker
```bash
cp .env.example .env        # vul ID_SALT en ADMINS in
docker compose up -d --build
```
De app luistert op poort 8080. De gegevens staan in het volume `arena-data`.

### Zonder Docker
```bash
cp .env.example .env        # en zet de waarden als omgevingsvariabelen
node --no-warnings server.js
```

### Lokaal uitproberen (zonder SSO)
```bash
npm run dev                 # iedereen is dan "test.gebruiker@unive.nl"
```
Open http://localhost:8080. Gebruik `DEV_USER` nooit in productie.

## 3. Instellingen

| Variabele | Betekenis |
|---|---|
| `ID_SALT` | **Verplicht.** Geheime willekeurige tekst. Logins worden hiermee omgezet naar een onherleidbaar id. Na livegang niet meer wijzigen |
| `ADMINS` | Logins van beheerders (komma-gescheiden). Zij kunnen alles verwijderen en een export downloaden |
| `AUTH_HEADER_ID` | Header met de login. Standaard `x-ms-client-principal-name` |
| `AUTH_HEADER_NAME` | Optionele header met de weergavenaam |
| `PORT` | Standaard 8080 |
| `DATA_DIR` | Map voor de database. Standaard `./data` (Docker: `/data`) |
| `SEED_EXAMPLES` | `true` = drie voorbeeldprompts bij een lege database |

## 4. Privacy en beveiliging (voor de privacyfunctionaris)

- **Opgeslagen per medewerker:** een gehasht id, de weergavenaam en het gekozen team. E-mailadressen en logins worden niet opgeslagen en niet aan andere spelers getoond.
- **Inhoud:** prompts, beoordelingen, hulpvragen en battle-voorstellen. Collega's zien elkaars naam bij hun bijdragen. Dat is bewust, want het spel draait om van elkaar leren.
- **Geen klantgegevens:** de pagina én de server weigeren prompts en hulpvragen met iets wat lijkt op een e-mailadres, IBAN, BSN (9 cijfers), 06-nummer of postcode met huisnummer. Dit is een vangnet en geen garantie. Communiceer de regel "nooit klantgegevens in een prompt" ook zelf.
- **Rechten:** iedereen kan alleen zijn eigen bijdragen verwijderen; beheerders alles. Je eigen prompt beoordelen kan niet. Per prompt telt één beoordeling per persoon.
- **Webbeveiliging:** strikte Content-Security-Policy, geen externe bronnen, en wijzigingen alleen met een eigen header (bescherming tegen verzoeken vanaf andere sites). Teksten van gebruikers worden altijd veilig weergegeven.
- **Bewaartermijn:** de app verwijdert zelf niets. Spreek een termijn af en ruim zo nodig op via de database.

## 5. Beheer

- **Back-up:** maak dagelijks een kopie van `arena.sqlite` (en de bijbehorende `-wal`-bestanden), of gebruik `sqlite3 arena.sqlite ".backup backup.sqlite"`.
- **Export:** beheerders kunnen `/api/export` openen voor alle gegevens in JSON.
- **Gezondheid:** `/health` geeft `{"ok":true}` (zonder login), handig voor monitoring.
- **Teams en categorieën** staan bovenaan `server.js` en in `public/index.html` (`TEAMS`, `CATS`). Pas ze in beide bestanden gelijk aan.
- **Battle-uitdagingen:** de vaste lijst staat in `public/index.html` (`POOL`). Collega's kunnen ook zelf voorstellen doen; het voorstel met de meeste stemmen wordt automatisch de uitdaging van de week erna.

## 6. Hoe het spel werkt

- **Punten:** delen 20, meedoen aan de battle +10, hulpvraag beantwoorden +15, beoordelen 10, uitproberen 5, feedback die nuttig gevonden wordt 5, hulpvraag of battle-voorstel 5, in de bibliotheek 50, battle winnen 40.
- **Bibliotheek:** komt automatisch tot stand. Een prompt komt erin bij minstens 3 beoordelingen met gemiddeld 4 sterren, of als hij een battle wint.
- **Battle-winnaar:** de hoogste gemiddelde score met minstens 2 beoordelingen, bepaald na afloop van de week (ISO-week, Europe/Amsterdam).
- **Coach van de week:** wie vorige week de meeste punten haalde.
- **Teamranglijst:** punten per deelnemer, zodat kleine teams eerlijk meedoen.
- De pagina kijkt elke 10 seconden of er iets nieuws is en ververst dan vanzelf.
