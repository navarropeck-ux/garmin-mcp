# Connettore Garmin per Claude

Un piccolo server [MCP](https://modelcontextprotocol.io) **in sola lettura** che permette a Claude di leggere **i tuoi** dati Garmin Connect (attività, sonno, HRV, frequenza cardiaca, body battery, stress, peso…) tramite la **Personal API** ufficiale di Garmin.

- Gira sul **tuo** account Cloudflare, con il piano Workers gratuito
- Funziona come **connettore personalizzato remoto** su claude.ai, quindi lo usi da web, desktop e telefono
- È protetto da **OAuth** e da una password che conosci solo tu
- I tuoi dati sanitari **non vengono salvati**: il server li prende da Garmin e li passa a Claude

> 🇬🇧 English guide: [README.md](README.md)

> **Progetto non ufficiale.** Non è affiliato, approvato o supportato da Garmin o da Anthropic. "Garmin" e "Claude" sono marchi dei rispettivi proprietari.

## Una copia per ogni persona

La Personal API di Garmin dà a ciascun utente l'accesso ai **propri dati**, con una chiave che si genera da solo. Questo progetto segue lo stesso principio: **ognuno pubblica la propria copia**, con il proprio account Cloudflare, la propria chiave Garmin e la propria password.

Non usare un'unica copia condivisa per altre persone. Andrebbe contro l'uso previsto della Personal API, e ti ritroveresti a custodire i dati sanitari di altri.

## Strumenti

| Strumento | Cosa restituisce |
|---|---|
| `garmin_list_activities` | Attività (dalla più recente) con km, durata, passo, FC, cadenza, dislivello, training effect, carico, VO2max, tempo nelle zone FC |
| `garmin_get_activity` | Il dettaglio di un'attività, anche con l'allenamento strutturato seguito |
| `garmin_daily_health` | Un giorno: riepilogo, sonno, FC, HRV, SpO2, età fitness |
| `garmin_health_trend` | Una metrica su un periodo: riepiloghi giornalieri, sonno, HRV, body battery, passi, stress, peso |
| `garmin_profile_and_zones` | Profilo e zone di frequenza cardiaca |
| `garmin_raw_get` | Qualsiasi altro percorso GET della Personal API (per esempio lo storico VO2max) |

## Cosa ti serve

- Un account Garmin con un dispositivo che sincronizza su Garmin Connect
- Un account [Cloudflare](https://dash.cloudflare.com/sign-up) gratuito
- Un account Claude che supporti i connettori personalizzati
- [Node.js](https://nodejs.org) 20 o più recente, solo per l'opzione B qui sotto

## 1. Crea la chiave Garmin

1. Accedi a **Garmin Connect Web** e apri la pagina **Personal API Key** ([guida di Garmin](https://developer.garmin.com/gc-developer-program/personal/personal-api)).
2. Premi **Create Key**, accetta i termini e scegli la scadenza (da 30 giorni a 1 anno).
3. Copia subito la chiave, perché Garmin la mostra una volta sola. Trattala come una password.

Scegli anche una **password lunga e casuale** (almeno 20 caratteri) per il connettore. Il modo più semplice per generarla è un password manager.

## 2. Pubblica il server

### Opzione A: pulsante Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/TUO-UTENTE/garmin-mcp)

1. Accedi a Cloudflare. La pagina crea una copia di questo repository nel tuo GitHub e configura il Worker.
2. Quando ti chiede i segreti, incolla la tua `GARMIN_API_KEY` e la tua `ACCESS_PASSWORD`.
3. Se ti chiede un KV namespace, lascia che Cloudflare ne crei uno nuovo.
4. Alla fine, annota l'URL del tuo Worker (`https://garmin-mcp.<tuo-sottodominio>.workers.dev`).

### Opzione B: da terminale

```sh
git clone https://github.com/TUO-UTENTE/garmin-mcp.git
cd garmin-mcp
npm install
npx wrangler login                       # si apre il browser: accedi a Cloudflare e consenti
npx wrangler deploy                      # crea il Worker e il database KV; annota l'URL *.workers.dev
npx wrangler secret put GARMIN_API_KEY   # incolla la chiave Garmin e premi Invio
npx wrangler secret put ACCESS_PASSWORD  # scrivi la password del connettore e premi Invio
```

Al primo `deploy`, Wrangler può chiederti di scegliere un sottodominio `workers.dev`. Va bene un nome qualsiasi.

Apri l'URL del Worker nel browser. Se vedi **"Server attivo"**, è tutto a posto.

## 3. Collegalo a Claude

1. In Claude apri **Impostazioni → Connettori → Aggiungi connettore personalizzato**.
2. Nome: `Garmin`. URL: `https://garmin-mcp.<tuo-sottodominio>.workers.dev/mcp` (non dimenticare `/mcp`).
3. Premi **Connetti**. Si apre la pagina del tuo server: inserisci la tua `ACCESS_PASSWORD` e premi **Consenti**.

Poi prova a chiedere: *"Riassumi i miei allenamenti delle ultime due settimane"* oppure *"Come ho dormito stanotte?"*

## Come funziona

```
Claude ──► /mcp ──► controllo OAuth ──► tool MCP ──► Garmin Personal API
```

- `src/index.ts` è la porta d'ingresso. Gestisce il login OAuth e la pagina di consenso con la password, poi passa le richieste autorizzate al server MCP (Streamable HTTP, senza stato).
- `src/tools.ts` contiene i tool MCP. I parametri sono definiti con Zod, e le attività vengono riassunte in unità leggibili (km, min/km, minuti).
- `src/garmin.ts` è il client Garmin. Scambia la tua chiave con un token valido 24 ore e lo tiene in cache nel KV.

Nel KV ci sono solo client, autorizzazioni e token OAuth, più il token Garmin in cache. Nessun dato sanitario.

## Sicurezza

- **La password è l'unica difesa.** Usane una lunga e casuale. I tentativi sbagliati sono limitati a 10 all'ora.
- **Cambiare la password non scollega i client già collegati.** Per revocare tutti gli accessi:
  1. Cancella tutte le voci nel KV del Worker (dashboard Cloudflare → Storage & Databases → KV).
  2. Imposta una nuova password con `npx wrangler secret put ACCESS_PASSWORD`.
  3. Ricollega Claude.
- I tool sono in sola lettura, e comunque la Personal API non può modificare il tuo account Garmin.
- Tieni aggiornate le librerie: esegui `npm audit`, poi `npm update`, poi `npx wrangler deploy`.
- Non mettere mai i segreti nel codice. Usa `npx wrangler secret put`. Per i test in locale, copia `.dev.vars.example` in `.dev.vars`, che git ignora.

## Manutenzione

- **La chiave Garmin scade** (al massimo dopo un anno). Creane una nuova ed esegui `npx wrangler secret put GARMIN_API_KEY`.
- **Per eliminare tutto**, esegui `npx wrangler delete` e cancella la chiave su Garmin Connect.

## Problemi comuni

| Messaggio | Soluzione |
|---|---|
| "Garmin rejected the Personal API key" | La chiave è scaduta, cancellata o copiata male. Creane una nuova e aggiorna `GARMIN_API_KEY`. |
| "Garmin is rate limiting requests" | Aspetta un minuto e riprova. |
| "Password sbagliata" / "Troppi tentativi" | La password è sbagliata. Dopo 10 errori bisogna aspettare un'ora. |
| Claude non si collega | Controlla che l'URL finisca con `/mcp` e che la pagina del Worker mostri "Server attivo". |

## Limiti

Il piano Workers gratuito ha limiti giornalieri di richieste e di tempo CPU per tutto l'account. Per un uso personale con Claude di solito bastano e avanzano.

## Licenza

[MIT](LICENSE)
