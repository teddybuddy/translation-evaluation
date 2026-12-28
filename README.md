# Translation Evaluation

Language experts log in and rate each bidder's translations for Adequacy and Fluency (1 to 5). Administrators see marks by bidder and by question as ratings arrive.

- **Website:** GitHub Pages (this repository). It holds code and made-up sample data only.
- **Data:** a private Google Sheet, reached through a Google Apps Script web app.

Add `?demo` to the site address to try it without a Google Sheet.

## Set up

### 1. Google Sheet

1. Create a blank Google Sheet. Do not share it with the experts or bidders.
2. Open **Extensions > Apps Script**. Replace the contents of `Code.gs` with [apps-script/Code.gs](apps-script/Code.gs) and save.
3. Reload the Sheet. Choose **Evaluation > 1. Set up this sheet** and allow access when asked.
4. In the **Users** tab, note the `admin` password in `new_password`. It is replaced by a hash at the first login.
5. In Apps Script choose **Deploy > New deployment > Web app**. Set *Execute as* to **Me** and *Who has access* to **Anyone**. Copy the URL ending in `/exec`.

"Anyone" lets the website reach the script. Every request except login still needs a valid session.

### 2. Connect the website

Put the URL in [config.js](config.js), then commit and push.

### 3. Add experts

Add one row per expert in the **Users** tab:

| username | name | role | languages | new_password | active |
|---|---|---|---|---|---|
| asha | Asha | evaluator | hindi, urdu | (a strong password) | yes |

- `languages` are target languages, spelled as in the file names. `*` means all.
- To reset a password, type a new one in `new_password`.
- Leave `password_hash` and `salt` alone.

### 4. Import translations

Log in as `admin`, open **Import** and choose the folder that holds the bidder folders:

```
bids/
  codefork/
    codefork_english_hindi.csv
    codefork_english_tamil.csv
    codefork_hindi_tamil.csv
```

Each CSV needs a header row with `id`, `source` and `translation`. UTF-8 and UTF-16 are accepted. Without an `id` column, rows are matched by position. Files whose source text does not line up are reported and block the import.

Use the same `id` for a question in the English and Hindi files. An expert sees both sources together, then the translations from English, then those from Hindi. The import cannot check that an English and a Hindi sentence with the same id mean the same thing.

To rate a sample, enter the number of questions and a seed. Every bidder and source language gets the same question ids. Once a pair has ratings, its translations are locked.

## Scoring

- A language's score is the mean of all Adequacy and Fluency ratings for that bidder in that target language, across all sentences, experts and both source languages.
- 4.5 or above: 15 marks. 4.0 to below 4.5: 10. 3.5 to below 4.0: 5. Below 3.5: 0.
- Slabs are decided from whole-number totals, so nothing is rounded up. Averages on screen are cut at four decimals.
- Experts see "Bidder A", "Bidder B" and so on. A bidder keeps the same letter for every question, language and expert. The key is in the **Bidders** tab and on the dashboard; experts never receive it. Do not edit that tab once rating has started.
- Blank translations are counted on the dashboard but are not rated and do not lower the score.
- Changing a rating adds a row to the `R_…` tab. The latest one counts and the earlier ones remain as a record.

## Progress

The **Progress** page shows how much is done overall, by language and by expert, with each expert's last rating time. It refreshes every 30 seconds.

## Updating the script

After changing `Code.gs`, use **Deploy > Manage deployments > Edit > New version**. This keeps the same URL.

## Tests

Run `python -m http.server` in this folder and open `http://localhost:8000/tests/`.
