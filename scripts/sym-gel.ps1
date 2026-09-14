<#
.SYNOPSIS
  Donne un nom à des adresses de `better-vibes.exe`, à partir du `.pdb`.

.DESCRIPTION
  Appelé par `scripts/lire-gel.mjs`, jamais à la main. Il existe séparément
  parce que résoudre un symbole demande `dbghelp.dll`, qui est une bibliothèque
  Windows : Node ne sait pas l'appeler, PowerShell si.

  **Pourquoi pas WinDbg.** Le journal dit « ouvrir avec WinDbg ou Visual
  Studio » depuis que les vidages existent, et aucun des quatre vidages écrits
  n'a jamais été ouvert : les outils de débogage Windows ne sont pas installés
  sur ce poste, et les installer demande un compte administrateur et plusieurs
  giga-octets. `dbghelp.dll` est déjà là, dans `System32`, et sait tout ce qu'on
  lui demande ici — le nom de la fonction et la ligne du fichier.

  **`PdbUnmatched` est la ligne à lire.** Un `.pdb` qui ne correspond pas à
  l'exécutable du vidage résout quand même, et répond des noms faux. Un outil de
  diagnostic qui ment est pire que pas d'outil : `lire-gel.mjs` refuse de
  continuer sur cette ligne-là.
#>
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [Parameter(Mandatory = $true)][string]$SymPath,
  [Parameter(Mandatory = $true)][string]$Base,
  [Parameter(Mandatory = $true)][string]$Size,
  [Parameter(Mandatory = $true)][string]$Addrs
)

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DbgHelp {
  [DllImport("dbghelp.dll", SetLastError=true, CharSet=CharSet.Ansi)]
  public static extern bool SymInitialize(IntPtr h, string path, bool invade);
  [DllImport("dbghelp.dll", SetLastError=true)]
  public static extern uint SymSetOptions(uint opts);
  [DllImport("dbghelp.dll", SetLastError=true, CharSet=CharSet.Ansi)]
  public static extern ulong SymLoadModuleEx(IntPtr h, IntPtr file, string img, string mod, ulong baseAddr, uint size, IntPtr data, uint flags);
  [DllImport("dbghelp.dll", SetLastError=true)]
  public static extern bool SymGetModuleInfo64(IntPtr h, ulong addr, IntPtr info);
  [DllImport("dbghelp.dll", SetLastError=true)]
  public static extern bool SymFromAddr(IntPtr h, ulong addr, out ulong disp, IntPtr info);
  [DllImport("dbghelp.dll", SetLastError=true)]
  public static extern bool SymGetLineFromAddr64(IntPtr h, ulong addr, out uint disp, IntPtr line);
  [DllImport("dbghelp.dll")]
  public static extern bool SymCleanup(IntPtr h);
}
'@

# Un faux identifiant de processus : on ne débogue personne, on lit un fichier.
$h = [IntPtr]::new(0x1234)
# UNDNAME (noms lisibles) | LOAD_LINES (fichier et ligne).
[void][DbgHelp]::SymSetOptions(0x00000002 -bor 0x00000010)

if (-not [DbgHelp]::SymInitialize($h, $SymPath, $false)) {
  "ERREUR SymInitialize $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  exit 1
}

$b = [Convert]::ToUInt64($Base, 16)
$sz = [Convert]::ToUInt32($Size, 16)
if ([DbgHelp]::SymLoadModuleEx($h, [IntPtr]::Zero, $Exe, $null, $b, $sz, [IntPtr]::Zero, 0) -eq 0) {
  "ERREUR SymLoadModuleEx $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"
  exit 1
}

# IMAGEHLP_MODULE64 : SymType à 32, LoadedPdbName à 580, PdbUnmatched à 1644.
$mi = [Runtime.InteropServices.Marshal]::AllocHGlobal(1700)
[Runtime.InteropServices.Marshal]::WriteInt32($mi, 0, 1680)
if ([DbgHelp]::SymGetModuleInfo64($h, $b, $mi)) {
  $pdb = [Runtime.InteropServices.Marshal]::PtrToStringAnsi([IntPtr]::Add($mi, 580))
  $unmatched = [Runtime.InteropServices.Marshal]::ReadInt32($mi, 1644)
  "PDB $pdb"
  "CONCORDE $(if ($unmatched -eq 0) { 'oui' } else { 'non' })"
} else {
  "PDB "
  "CONCORDE inconnu"
}

# SYMBOL_INFO : SizeOfStruct 88, MaxNameLen à 80, Name à 84.
$max = 1024
$sym = [Runtime.InteropServices.Marshal]::AllocHGlobal(88 + $max)
# IMAGEHLP_LINE64 : SizeOfStruct 40, LineNumber à 16, FileName à 24.
$line = [Runtime.InteropServices.Marshal]::AllocHGlobal(64)

foreach ($a in ($Addrs -split ",")) {
  if (-not $a) { continue }
  $addr = [Convert]::ToUInt64($a, 16)
  [Runtime.InteropServices.Marshal]::WriteInt32($sym, 0, 88)
  [Runtime.InteropServices.Marshal]::WriteInt32($sym, 80, $max)
  $disp = [uint64]0
  if ([DbgHelp]::SymFromAddr($h, $addr, [ref]$disp, $sym)) {
    $name = [Runtime.InteropServices.Marshal]::PtrToStringAnsi([IntPtr]::Add($sym, 84))
    $out = "0x{0:x} {1}+0x{2:x}" -f $addr, $name, $disp
    [Runtime.InteropServices.Marshal]::WriteInt32($line, 0, 40)
    $ld = [uint32]0
    if ([DbgHelp]::SymGetLineFromAddr64($h, $addr, [ref]$ld, $line)) {
      $fp = [Runtime.InteropServices.Marshal]::ReadIntPtr($line, 24)
      $ln = [Runtime.InteropServices.Marshal]::ReadInt32($line, 16)
      $out += " @" + [Runtime.InteropServices.Marshal]::PtrToStringAnsi($fp) + ":" + $ln
    }
    $out
  } else {
    "0x{0:x} ?" -f $addr
  }
}
[void][DbgHelp]::SymCleanup($h)
