# Rendre le prochain gel lisible.
#
#   Clic droit sur PowerShell -> « Exécuter en tant qu'administrateur », puis :
#   .\scripts\enable-crash-dumps.ps1
#
# **Pourquoi ce fichier existe.** Le 07/08/2026, l'application a été tuée par
# Windows pour non-réponse — `AppHangB1`, la boucle de messages ne répondait
# plus. L'événement le dit, et c'est tout ce qu'il dit : aucun rapport n'a
# survécu, donc aucune pile, donc aucun moyen de nommer l'appel qui bloquait.
# On a su QUE ça avait gelé, jamais OÙ.
#
# Ce réglage demande à Windows d'écrire un vidage complet au moment où il tue le
# processus. Ça ne coûte rien tant que rien ne gèle ; le jour où ça recommence,
# on a la pile du thread bloqué — c'est-à-dire la réponse.
#
# `DumpType = 2` : complet, pas seulement le tas. Un vidage minimal donne la
# pile du thread fautif et perd l'état des autres, or un gel se comprend
# justement en regardant qui attend quoi. Compter 200 à 600 Mo par vidage, d'où
# les cinq exemplaires au plus — au-delà, on garde du poids sans rien apprendre.
#
# Le dossier est celui que Windows utilise par défaut pour ça : les outils qui
# savent lire un `.dmp` (WinDbg, Visual Studio) l'ouvrent sans configuration.

$ErrorActionPreference = "Stop"

$Key = "HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting\LocalDumps\better-vibes.exe"
$Folder = "%LOCALAPPDATA%\CrashDumps"

# L'élévation ne se devine pas : sans elle, l'écriture échoue sur un message de
# permission que personne ne relie à « il fallait être administrateur ».
$me = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "À lancer en administrateur : HKLM n'est pas accessible autrement."
}

New-Item -Path $Key -Force | Out-Null
# `ExpandString` et non `String` : c'est ce qui fait que `%LOCALAPPDATA%` est
# résolu par Windows au moment du vidage. Écrit en chaîne simple, le dossier
# s'appellerait littéralement « %LOCALAPPDATA% » à la racine du disque.
Set-ItemProperty -Path $Key -Name "DumpFolder" -Value $Folder -Type ExpandString
Set-ItemProperty -Path $Key -Name "DumpType"   -Value 2 -Type DWord
Set-ItemProperty -Path $Key -Name "DumpCount"  -Value 5 -Type DWord

New-Item -ItemType Directory -Force ([Environment]::ExpandEnvironmentVariables($Folder)) | Out-Null

Write-Host "Vidages activés." -ForegroundColor Green
Get-ItemProperty -Path $Key | Select-Object DumpFolder, DumpType, DumpCount | Format-List
Write-Host "Au prochain gel : $([Environment]::ExpandEnvironmentVariables($Folder))"
