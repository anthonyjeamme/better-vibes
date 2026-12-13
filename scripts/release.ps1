# Publier une version : construire, signer, produire le manifeste, envoyer sur R2.
#
# **EN SECOURS SEULEMENT.** La voie normale est le workflow GitHub
# `.github/workflows/publication.yml`, déclenché par un tag `vX.Y.Z` annoté :
# il publie Windows ET macOS. Ce script ne construit que Windows, et son
# `latest.json` n'annonce que Windows : lancé après une publication par
# GitHub, il retire macOS du manifeste, et les Mac ne voient plus aucune mise
# à jour jusqu'à la suivante. Ne jamais publier par les deux voies pour une
# même version, ni pendant qu'un workflow de publication tourne.
#
#   .\scripts\release.ps1 -Notes "Groupes de projets, icônes, mise à jour"
#   .\scripts\release.ps1 -Notes "..." -NoUpload   # construire seulement
#   .\scripts\release.ps1 -Notes "..." -Bump patch # 0.1.0 -> 0.1.1, puis publier
#
# Ce qu'il faut une seule fois :
#   - la clé de signature dans ~\.tauri\better-vibes.key  (SAUVEGARDE-LA : sans
#     elle, plus aucune mise à jour ne sera acceptée par les installations
#     existantes, et il faudra les réinstaller à la main) ;
#   - les identifiants Cloudflare dans ~\.tauri\ultima-release.ps1 — on réutilise
#     le même compte R2, sous un préfixe distinct. Un jeton d'API, pas
#     `wrangler login` : le jeton fixe le compte, une session OAuth globale peut
#     pointer ailleurs sans prévenir.
#
# La version fait foi dans src-tauri\tauri.conf.json. `-Bump` l'incrémente pour
# toi : oublier de le faire produit une version identique à la précédente, que
# personne ne téléchargera puisque rien ne paraît plus récent.

# `PositionalBinding=$false` : sans lui, le filet ci-dessous ne tiendrait pas.
# Un mot qui traîne se ferait attraper par `-Bump` avant d'arriver jusqu'à
# `$Rest`, et mourrait sur son `ValidateSet`.
[CmdletBinding(PositionalBinding = $false)]
param(
    [Parameter(Position = 0)]
    [string]$Notes = "",
    [ValidateSet("", "patch", "minor", "major")]
    [string]$Bump = "",
    [switch]$NoUpload,
    # **Le filet, et il a déjà servi six fois sans que personne le voie.** Le
    # fil en ligne contient des entrées d'un seul mot, guillemet ouvrant
    # compris : `"Les`, `"La`, `"Reconstruction`. La citation du lanceur s'est
    # perdue en chemin, `-Notes` n'a reçu que le premier mot, et la publication
    # a réussi — un changelog amputé ne fait échouer aucun build, il ne se voit
    # qu'une fois en ligne, et à ce moment-là la version est installée partout.
    # On rassemble donc ce qui traîne au lieu de le laisser tomber.
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Rest
)

$ErrorActionPreference = "Stop"

if ($Rest) { $Notes = (@($Notes) + $Rest) -join " " }
# Une citation perdue laisse ses guillemets dans le texte.
$Notes = $Notes.Trim().Trim('"').Trim()

# ---- configuration -----------------------------------------------------------
# Le seau R2 servi par dl.bettervibes.app, sur le même compte Cloudflare que
# `ultima-release` — donc les mêmes identifiants.
#
# **Il n'y a plus de préfixe.** Il existait pour une raison précise : on
# partageait `ultima-release` avec un autre produit et il fallait un dossier à
# nous. Le seau est maintenant dédié, et il s'appelle `better-vibes` — le
# préfixe aurait donné `better-vibes/better-vibes/releases/…`, un niveau qui ne
# sépare plus rien et qu'on écrirait deux fois par distraction.
#
# On pouvait le faire sans risque parce que **rien d'extérieur ne dépend encore
# de ces chemins** : aucune installation ne lit ce domaine, la seule qui le lira
# est celle qu'on publiera après ce changement. C'est la dernière fenêtre pour
# le faire gratuitement.
$Bucket = "better-vibes"
$BaseUrl = "https://dl.bettervibes.app"
$KeyPath = Join-Path $HOME ".tauri\better-vibes.key"
# Deux fichiers : le mot de passe de notre cle de signature, et les
# identifiants Cloudflare du compte R2 - partages avec ultima, qui utilise
# le meme seau.
$Secrets = Join-Path $HOME ".tauri\better-vibes-release.ps1"
$CloudSecrets = Join-Path $HOME ".tauri\ultima-release.ps1"
# ------------------------------------------------------------------------------

$Root = Split-Path $PSScriptRoot -Parent
$ConfPath = Join-Path $Root "src-tauri\tauri.conf.json"

if (-not (Test-Path $KeyPath)) { throw "Clé de signature absente : $KeyPath" }

# ---- version -----------------------------------------------------------------
if ($Bump) {
    $raw = Get-Content $ConfPath -Raw
    $current = ([regex]'"version": "(\d+)\.(\d+)\.(\d+)"').Match($raw)
    if (-not $current.Success) { throw "Version illisible dans tauri.conf.json" }
    $mj = [int]$current.Groups[1].Value
    $mn = [int]$current.Groups[2].Value
    $pt = [int]$current.Groups[3].Value
    switch ($Bump) {
        "major" { $mj++; $mn = 0; $pt = 0 }
        "minor" { $mn++; $pt = 0 }
        "patch" { $pt++ }
    }
    $next = "$mj.$mn.$pt"
    # Remplacement ciblé sur la première occurrence : le fichier contient
    # d'autres numéros, et une réécriture JSON complète réordonnerait tout.
    #
    # `[regex]::Replace` et non l'opérateur `-replace` : ce dernier n'accepte
    # pas de compte, et le lui passer quand même est une erreur d'analyse — pas
    # une occurrence de trop. `-Bump` n'avait donc jamais fonctionné, ce qui ne
    # se voyait pas puisque la première publication n'en avait pas eu besoin.
    $raw = [regex]::Replace(
        $raw,
        '"version": "\d+\.\d+\.\d+"',
        """version"": ""$next""",
        1
    )
    [IO.File]::WriteAllText($ConfPath, $raw, (New-Object Text.UTF8Encoding $false))

    # Les deux autres suivent, et pas par souci de symétrie : `tauri.conf.json`
    # l'emporte sur `CARGO_PKG_VERSION`, donc l'application était juste — mais
    # le journal de compilation annonçait « better-vibes v0.1.0 » en produisant
    # un 0.1.1. Trois vérités pour un seul numéro, c'est une heure perdue le
    # jour où l'on doute.
    foreach ($f in @(
        @{ path = (Join-Path $Root "src-tauri\Cargo.toml"); rx = '(?m)^version = "\d+\.\d+\.\d+"'; to = "version = ""$next""" },
        @{ path = (Join-Path $Root "package.json");         rx = '"version": "\d+\.\d+\.\d+"'; to = """version"": ""$next""" }
    )) {
        if (Test-Path $f.path) {
            $t = [IO.File]::ReadAllText($f.path)
            $t = [regex]::Replace($t, $f.rx, $f.to, 1)
            [IO.File]::WriteAllText($f.path, $t, (New-Object Text.UTF8Encoding $false))
        }
    }

    Write-Host "Version -> $next" -ForegroundColor Cyan
}

$Conf = Get-Content $ConfPath -Raw | ConvertFrom-Json
$Version = $Conf.version
$Product = $Conf.productName

# **Les notes, relues avant de construire.** Elles partent dans `history.json`,
# que l'application affiche telles quelles : c'est du texte destiné à un
# lecteur, pas un champ technique. L'afficher ici est le seul moment où une
# amputation ou un accent mangé se rattrape encore — après, il faut republier.
# Et on refuse le vide plutôt que d'empiler une entrée muette dans le fil : le
# commentaire d'`About.tsx` affirme depuis toujours que ce script « exige ses
# notes », ce qui n'était pas vrai.
if (-not $NoUpload -and -not $Notes) {
    throw "Notes de version absentes : -Notes `"...`" (elles paraissent dans l'application)"
}

# **Des accents passés deux fois au décodeur.** La 0.4.102 est partie avec
# « dÃ©sormais » : le texte était arrivé en UTF-8 et avait été relu en
# Windows-1252 par ce qui a lancé le script. Le motif est sans ambiguïté — un
# « Ã » ou un « Â » suivi d'un octet de continuation n'apparaît dans aucune
# phrase française — donc on le répare au lieu de refuser, et on le dit.
# Tout en codes de caractères : ce fichier est relu par PowerShell 5.1, pour
# qui un guillemet typographique dans une chaîne en ferme une autre.
$Mangled = "[$([char]0xC3)$([char]0xC2)]"
$Replacement = [string][char]0xFFFD
if ($Notes -match $Mangled) {
    $cp1252 = [Text.Encoding]::GetEncoding(1252)
    $repaired = [Text.Encoding]::UTF8.GetString($cp1252.GetBytes($Notes))
    # Relue d'un coup, une note saine perd ses accents en caractères de
    # remplacement ; une note abîmée retrouve les siens et n'a plus de « Ã ».
    if ($repaired.Contains($Replacement) -or $repaired -match $Mangled) {
        throw "Notes mal encodées et irréparables : $Notes"
    }
    Write-Host "Notes ré-encodées (UTF-8 relu en Windows-1252) : $repaired" -ForegroundColor Yellow
    $Notes = $repaired
}
if ($Notes.Contains($Replacement)) { throw "Notes mal encodées (caractère de remplacement) : $Notes" }

# **Un seul mot, c'est une citation perdue.** De la 0.4.11 à la 0.4.19, le fil
# a reçu `"Les`, `"La`, `"Reconstruction` : le filet `$Rest` plus haut rattrape
# le cas où le shell coupe, pas celui où le lanceur jette le reste. Une vraie
# note dit au moins sujet, verbe, complément.
if ($Notes -and (($Notes -split '\s+') | Where-Object { $_ }).Count -lt 3) {
    throw "Notes trop courtes, citation probablement perdue : « $Notes »"
}

# **Les notes sont en français**, comme le reste du fil : le changelog du site
# et l'application les affichent telles quelles, l'une à côté de l'autre. On
# compte les petits mots les plus fréquents de chaque langue ; une note qui en
# a plus d'anglais que de français est presque toujours écrite en anglais.
$words = ($Notes.ToLowerInvariant() -split "[^\p{L}']+") | Where-Object { $_ }
$en = @($words | Where-Object { $_ -in @('the','and','is','are','now','with','for','no','longer','when','from','to','of','in','it','its','be','can','your','you') }).Count
$fr = @($words | Where-Object { $_ -in @('le','la','les','et','est','sont','un','une','des','du','de','plus','quand','dans','sur','pour','au','aux','ne','se') }).Count
if ($en -gt $fr) {
    throw "Notes en anglais ? Elles s'écrivent en français : « $Notes »"
}
Write-Host "Notes : $Notes" -ForegroundColor DarkGray

# ---- secrets -----------------------------------------------------------------
# L'ordre compte : le fichier d'ultima definit lui aussi un mot de passe de
# cle, pour la sienne. Charge en second, il ecrasait le notre et la signature
# echouait sur une cle pourtant valide.
if (Test-Path $CloudSecrets) { . $CloudSecrets }
$env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD = $null
if (Test-Path $Secrets) { . $Secrets }
$env:TAURI_SIGNING_PRIVATE_KEY = (Get-Content $KeyPath -Raw).Trim()
if (-not $env:TAURI_SIGNING_PRIVATE_KEY_PASSWORD) {
    # La cle porte un vrai mot de passe, et pas par gout : Windows ne sait pas
    # exporter une variable vide, donc une cle sans mot de passe rend la
    # signature impossible ailleurs que dans une invite interactive.
    throw "Mot de passe de la cle absent - voir $Secrets"
}

# ---- l'adaptateur, à plat ----------------------------------------------------
# Il part avec l'application. pnpm n'installe que des liens symboliques : sans
# cette copie, l'application installée ne trouve rien.
Write-Host "Adaptateur ACP..." -ForegroundColor Cyan
Push-Location $Root
try { node scripts/vendor-agent.mjs } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) { throw "vendor-agent a échoué" }

# ---- les tests ----------------------------------------------------------------
# `pnpm build` exerce déjà le TypeScript (`try-all`) avant de construire. Rien
# ne lançait les tests Rust : soixante-dix tests qui ne tournent qu'à la main
# ne protègent pas une publication.
Write-Host "Tests Rust..." -ForegroundColor Cyan
Push-Location $Root
try { cargo test --manifest-path src-tauri/Cargo.toml --quiet } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) { throw "cargo test a échoué" }

# ---- construction ------------------------------------------------------------
Write-Host "Construction de $Product $Version..." -ForegroundColor Cyan
Push-Location $Root
try { pnpm tauri build } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) { throw "tauri build a échoué" }

$Setup = Join-Path $Root "src-tauri\target\release\bundle\nsis\${Product}_${Version}_x64-setup.exe"
$Sig = "$Setup.sig"
if (-not (Test-Path $Setup)) { throw "Installateur introuvable : $Setup" }
if (-not (Test-Path $Sig)) { throw "Signature absente — createUpdaterArtifacts est-il actif ?" }

# ---- les symboles ------------------------------------------------------------
# **Sans eux, un gel ne se lit pas.** `scripts/lire-gel.mjs` met un nom sur les
# adresses d'un vidage grâce au `.pdb` de *cette* compilation-là, et d'aucune
# autre. Il ne vivait que dans `target\release`, que le prochain build écrase et
# qu'un `cargo clean` efface : le gel du 6 octobre est tombé sur une 0.4.65 dont
# le `.pdb` n'existait plus, et sa pile est restée une suite de « ? ».
#
# On garde donc l'exécutable avec son `.pdb`, par version, hors du dépôt et hors
# du dossier d'installation — une désinstallation emporterait ce dernier. Le
# script de lecture retrouve le bon en comparant l'empreinte de l'exécutable.
# Et on refuse de publier sans : une version dont les gels sont illisibles,
# c'est exactement ce qu'on vient de vivre.
$Release = Join-Path $Root "src-tauri\target\release"
$Pdb = Join-Path $Release "better_vibes.pdb"
if (-not (Test-Path $Pdb)) { throw "Symboles absents : $Pdb" }
$Symboles = Join-Path $env:LOCALAPPDATA "better-vibes-symboles\$Version"
New-Item -ItemType Directory -Force $Symboles | Out-Null
Copy-Item (Join-Path $Release "better-vibes.exe"), $Pdb $Symboles -Force
Write-Host "Symboles gardés dans $Symboles" -ForegroundColor DarkGray

# ---- le manifeste ------------------------------------------------------------
# C'est tout le « serveur de mise à jour » : un fichier statique. L'application
# le lit, compare la version, et vérifie la signature avant d'installer quoi que
# ce soit — c'est ça qui rend sûr un hébergement aussi simple.
$Stamp = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
$Manifest = @{
    version   = $Version
    notes     = $Notes
    pub_date  = $Stamp
    platforms = @{
        "windows-x86_64" = @{
            signature = (Get-Content $Sig -Raw).Trim()
            url       = "$BaseUrl/releases/$Version/${Product}_${Version}_x64-setup.exe"
        }
    }
} | ConvertTo-Json -Depth 5

$Out = Join-Path $Root "dist-release"
New-Item -ItemType Directory -Force $Out | Out-Null
[IO.File]::WriteAllText((Join-Path $Out "latest.json"), $Manifest, (New-Object Text.UTF8Encoding $false))
Copy-Item $Setup $Out -Force

# ---- le fil des versions -----------------------------------------------------
# Un changelog qui ne peut pas pourrir, parce qu'il est un **sous-produit de la
# publication** : ce script exige déjà `-Notes`, écrites au moment de livrer par
# celui qui livre. Un CHANGELOG.md tenu à la main se dessèche dès que plus
# personne n'est forcé de l'écrire.
#
# On repart de ce qui est **en ligne**, pas d'une copie locale : c'est le seau
# qui fait foi, et publier depuis une autre machine ne doit pas amputer le fil.
#
# **Et on le relit en UTF-8, explicitement.** Sans `charset` dans le
# `Content-Type`, PowerShell 5.1 décode le corps de la réponse en ISO-8859-1 :
# chaque « é » revenait en « Ã© », repartait en UTF-8 à la publication
# suivante, et revenait « ÃÂ© » à celle d'après. Un octet accentué doublait à
# chaque version — le fil pesait 168 Mo à la 0.4.43, et wrangler a fini par
# refuser d'envoyer un fichier de plus de 300 Mo. On lit donc les octets bruts
# et on les décode nous-mêmes.
#
# `WebClient.DownloadData` et non `Invoke-WebRequest` : ce dernier rend déjà
# une **chaîne** pour un `application/json`, donc déjà décodée de travers — il
# n'y a plus d'octets à sauver à ce moment-là.
function Read-Json($url) {
    $client = New-Object Net.WebClient
    try { $bytes = $client.DownloadData($url) } finally { $client.Dispose() }
    [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
}

$History = @()
try {
    $existing = Read-Json "$BaseUrl/releases/history.json"
    if ($existing) { $History = @($existing) }
} catch {
    # Premier passage : on amorce avec ce que le manifeste en ligne annonce
    # encore. Ses notes ont été écrites par la publication précédente — on ne
    # réinvente donc rien, et le fil ne commence pas amputé de la version que
    # tout le monde a installée.
    Write-Host "Pas d'historique en ligne — amorçage depuis le manifeste." -ForegroundColor Yellow
    try {
        $prev = Read-Json "$BaseUrl/releases/latest.json"
        if ($prev.version) {
            $History = @(@{ version = $prev.version; date = $prev.pub_date; notes = $prev.notes })
        }
    } catch { }
}
# Republier une version écrase son entrée plutôt que de la doubler.
$History = @(@{ version = $Version; date = $Stamp; notes = $Notes }) +
           @($History | Where-Object { $_.version -ne $Version })
[IO.File]::WriteAllText(
    (Join-Path $Out "history.json"),
    ($History | ConvertTo-Json -Depth 4),
    (New-Object Text.UTF8Encoding $false))

$Size = "{0:N1} Mo" -f ((Get-Item $Setup).Length / 1MB)
Write-Host "Prêt dans dist-release/ ($Size)" -ForegroundColor Green

if ($NoUpload) {
    Write-Host "Envoi ignoré. Disposition attendue sur R2 :" -ForegroundColor Yellow
    Write-Host "  releases/$Version/$(Split-Path $Setup -Leaf)"
    Write-Host "  releases/latest/${Product}_x64-setup.exe"
    Write-Host "  releases/history.json"
    Write-Host "  releases/latest.json"
    exit 0
}

if (-not $Bucket) {
    throw "Seau R2 non renseigne : voir `$Bucket en tete de ce script."
}

if (-not $env:CLOUDFLARE_API_TOKEN -or -not $env:CLOUDFLARE_ACCOUNT_ID) {
    throw "Identifiants Cloudflare absents — voir $Secrets, ou utiliser -NoUpload"
}

Write-Host "Envoi vers le seau '$Bucket'..." -ForegroundColor Cyan
Push-Location $Root
try {
    # Trois objets, et l'ordre compte : le manifeste **en dernier**. C'est lui
    # qui annonce la version ; publié avant le fichier, il enverrait les
    # installations chercher quelque chose qui n'existe pas encore.
    npx wrangler r2 object put "$Bucket/releases/$Version/${Product}_${Version}_x64-setup.exe" --file $Setup --remote
    if ($LASTEXITCODE -ne 0) { throw "envoi de l'installateur échoué" }

    # Une adresse stable, pour envoyer le lien à quelqu'un sans lui donner un
    # numéro de version qui sera périmé demain.
    npx wrangler r2 object put "$Bucket/releases/latest/${Product}_x64-setup.exe" --file $Setup --remote
    if ($LASTEXITCODE -ne 0) { throw "envoi du lien stable échoué" }

    # Avant le manifeste : le fil des versions est du contenu, pas une annonce.
    # Publié après, on aurait une version qui s'installe et un « ce qui a
    # changé » qui ne la connaît pas encore.
    npx wrangler r2 object put "$Bucket/releases/history.json" --file (Join-Path $Out "history.json") --content-type "application/json" --remote
    if ($LASTEXITCODE -ne 0) { throw "envoi de l'historique échoué" }

    npx wrangler r2 object put "$Bucket/releases/latest.json" --file (Join-Path $Out "latest.json") --content-type "application/json" --remote
    if ($LASTEXITCODE -ne 0) { throw "envoi du manifeste échoué" }
} finally { Pop-Location }

Write-Host ""
Write-Host "$Product $Version publié." -ForegroundColor Green
Write-Host "Lien à envoyer : $BaseUrl/releases/latest/${Product}_x64-setup.exe"
