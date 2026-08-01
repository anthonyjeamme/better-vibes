# Publier une version : construire, signer, produire le manifeste, envoyer sur R2.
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

param(
    [string]$Notes = "",
    [ValidateSet("", "patch", "minor", "major")]
    [string]$Bump = "",
    [switch]$NoUpload
)

$ErrorActionPreference = "Stop"

# ---- configuration -----------------------------------------------------------
$Bucket = "ultima-release"
$BaseUrl = "https://ultima.statushive.app"
$Prefix = "better-vibes"                       # le dossier à nous dans le seau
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
    Write-Host "Version -> $next" -ForegroundColor Cyan
}

$Conf = Get-Content $ConfPath -Raw | ConvertFrom-Json
$Version = $Conf.version
$Product = $Conf.productName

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

# ---- construction ------------------------------------------------------------
Write-Host "Construction de $Product $Version..." -ForegroundColor Cyan
Push-Location $Root
try { pnpm tauri build } finally { Pop-Location }
if ($LASTEXITCODE -ne 0) { throw "tauri build a échoué" }

$Setup = Join-Path $Root "src-tauri\target\release\bundle\nsis\${Product}_${Version}_x64-setup.exe"
$Sig = "$Setup.sig"
if (-not (Test-Path $Setup)) { throw "Installateur introuvable : $Setup" }
if (-not (Test-Path $Sig)) { throw "Signature absente — createUpdaterArtifacts est-il actif ?" }

# ---- le manifeste ------------------------------------------------------------
# C'est tout le « serveur de mise à jour » : un fichier statique. L'application
# le lit, compare la version, et vérifie la signature avant d'installer quoi que
# ce soit — c'est ça qui rend sûr un hébergement aussi simple.
$Manifest = @{
    version   = $Version
    notes     = $Notes
    pub_date  = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ssZ")
    platforms = @{
        "windows-x86_64" = @{
            signature = (Get-Content $Sig -Raw).Trim()
            url       = "$BaseUrl/$Prefix/releases/$Version/${Product}_${Version}_x64-setup.exe"
        }
    }
} | ConvertTo-Json -Depth 5

$Out = Join-Path $Root "dist-release"
New-Item -ItemType Directory -Force $Out | Out-Null
[IO.File]::WriteAllText((Join-Path $Out "latest.json"), $Manifest, (New-Object Text.UTF8Encoding $false))
Copy-Item $Setup $Out -Force

$Size = "{0:N1} Mo" -f ((Get-Item $Setup).Length / 1MB)
Write-Host "Prêt dans dist-release/ ($Size)" -ForegroundColor Green

if ($NoUpload) {
    Write-Host "Envoi ignoré. Disposition attendue sur R2 :" -ForegroundColor Yellow
    Write-Host "  $Prefix/releases/$Version/$(Split-Path $Setup -Leaf)"
    Write-Host "  $Prefix/releases/latest/${Product}_x64-setup.exe"
    Write-Host "  $Prefix/releases/latest.json"
    exit 0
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
    npx wrangler r2 object put "$Bucket/$Prefix/releases/$Version/${Product}_${Version}_x64-setup.exe" --file $Setup --remote
    if ($LASTEXITCODE -ne 0) { throw "envoi de l'installateur échoué" }

    # Une adresse stable, pour envoyer le lien à quelqu'un sans lui donner un
    # numéro de version qui sera périmé demain.
    npx wrangler r2 object put "$Bucket/$Prefix/releases/latest/${Product}_x64-setup.exe" --file $Setup --remote
    if ($LASTEXITCODE -ne 0) { throw "envoi du lien stable échoué" }

    npx wrangler r2 object put "$Bucket/$Prefix/releases/latest.json" --file (Join-Path $Out "latest.json") --content-type "application/json" --remote
    if ($LASTEXITCODE -ne 0) { throw "envoi du manifeste échoué" }
} finally { Pop-Location }

Write-Host ""
Write-Host "$Product $Version publié." -ForegroundColor Green
Write-Host "Lien à envoyer : $BaseUrl/$Prefix/releases/latest/${Product}_x64-setup.exe"
