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

Log in as `admin` and open **Import**. Choose the source folder and the reference folder, then type each bidder's name and choose that bidder's folder. You can add several at once or come back later.

```
source/                 source_english.csv, source_hindi.csv
reference/              reference_assamese.csv, reference_tamil.csv, ...   (optional; may be in source/)
acme_technologies/      vendor_english_assamese.csv, vendor_hindi_assamese.csv, ...
```

- Every file has the columns `id`, `question`, `option_a` to `option_d`, in UTF-8 or UTF-16.
- The typed name is the bidder's name on the dashboard. If you leave it empty, the folder name is suggested. Capital letters do not make a different bidder.
- A bidder's files may be in deeper folders. File names need a source and a target language, such as `vendor_english_tamil.csv` or `Acme_English_Tamil_source_english.csv`. Common spellings such as `oriya` and `gujrati` are accepted. Other CSV files are listed as not used.
- If a bidder has the same language file in two folders, such as two runs, the import stops until you untick one.
- Rows are matched by `id` only. Bidder files do not repeat the source text, so the import cannot detect a translation placed against the wrong id.

A question and its options are rated together as one translation. An expert sees the English and Hindi sources, and the reference translation, which stay in view while scrolling, then a card for each translation, first from English and then from Hindi. For English to Hindi, the Hindi source is the reference unless there is a `reference_hindi.csv`.

Adding a bidder does not change the others, even after rating has started. A bidder without ratings can be replaced or removed. One with ratings is locked.

Choose **All questions** or a **Random sample**, for example 50 of 187. The sample is drawn once, so every bidder, source and target language gets the same question ids. The ids are shown before import, and the sample number is recorded in the `selection` column of the **Pairs** tab. The first import fixes the choice for every later bidder. To choose again, remove every bidder before rating starts.

## Scoring

- A language's score is the mean of all Adequacy and Fluency ratings for that bidder in that target language, across all sentences, experts and both source languages.
- 4.5 or above: 15 marks. 4.0 to below 4.5: 10. 3.5 to below 4.0: 5. Below 3.5: 0.
- Slabs are decided from whole-number totals, so nothing is rounded up. Averages on screen are cut at four decimals.
- Experts see "Bidder A", "Bidder B" and so on. A bidder keeps the same letter for every question, language and expert. Letters are dealt in a secret order until the first rating and are fixed after that. The key is in the **Bidders** tab and on the dashboard; experts never receive it. Do not edit that tab once rating has started.
- Blank translations are counted on the dashboard but are not rated and do not lower the score.
- Changing a rating adds a row to the `R_…` tab. The latest one counts and the earlier ones remain as a record.

## Progress

The **Progress** page shows how much is done overall, by language and by expert, with each expert's last rating time. It refreshes every 30 seconds.

## Updating the script

After changing `Code.gs`, use **Deploy > Manage deployments > Edit > New version**. This keeps the same URL.

## Tests

Run `python -m http.server` in this folder and open `http://localhost:8000/tests/`.
