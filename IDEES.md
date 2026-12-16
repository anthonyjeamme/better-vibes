# Idées

Statuts : **en cours** · **à faire** · **à réfléchir**

## Prochains chantiers

1. **Séparation serveur / client** — **à faire**
   - But : les agents tournent dans un serveur indépendant de Tauri ; une seule interface web pour mobile et desktop.
   - Périmètre : serveur en service système, interface de mobile.bettervibes.app, Tauri réduit à une coquille, installeur « serveur seulement ». La brique `agents` sans Tauri de la branche `codex-fournisseur` prépare le terrain.
   - Détail : section « Architecture serveur / client ».
2. **Profils par projet** — **à faire**
   - Voir la section « Profils ».
3. **Connexion directe téléphone ↔ PC par tunnel Cloudflare** — **en cours**
   - Fait : la porte du poste (demandes signées par une clé par appareil, droits vérifiés par le PC), le tunnel (cloudflared, `tunnel-<id>.bettervibes.app`), le téléphone et le connecteur vocal qui l'empruntent avec repli sur Supabase. Voir `docs/porte.md`.
   - Reste : le jeton Cloudflare du compte qui tient bettervibes.app (sans lui, aucun tunnel nommé n'est créé) ; les lectures et le temps réel encore par Supabase ; un écran pour voir et révoquer ses appareils ; le balayage des tunnels de machines révoquées ; l'accès aux sites locaux.
4. **Archivage des conversations** — **fait**
   - Archiver / désarchiver sur PC, mobile et vocal ; recherche dans tout l'historique du PC par la porte. Voir `docs/porte.md` et `conversations.rs`.

## Agents et fournisseurs

- **en cours** — Support Codex via `codex app-server`, derrière une brique commune « fournisseur d'agent » avec un format d'événements à nous.
- **à réfléchir** — Plus tard : passer Claude Code sur le SDK direct derrière cette même brique, en s'inspirant de t3code (tests par sessions enregistrées et rejouées, compaction, limites, reprise de tour).
- **à faire** — Mode « lecture seule » formel par conversation : un vrai réglage appliqué par les permissions (pas d'écriture de fichiers, commandes en lecture seule), exposé comme interrupteur dans l'outil MCP d'envoi, traduit par fournisseur (sandbox read-only Codex, outils d'écriture bloqués côté Claude).

## Profils

- **à faire** — Profils par projet, définis dans `.better-vibes` et versionnés (ex. développeur, product owner, non technique) : consignes de comportement (ex. « explique la cause simplement avant de corriger, une seule vérification ciblée ») et éventuellement droits (ex. pas de migrations sans relecture). Au premier lancement, Better Vibes demande « tu es quel profil ? » ; le choix reste sur la machine, jamais versionné. Les consignes sont injectées dans chaque conversation, quel que soit le fournisseur (Claude ou Codex) ; l'AGENTS.md du projet peut pointer vers ces fichiers.

## Comptes et quotas

- **à faire** — Retirer `ANTHROPIC_API_KEY` de l'environnement des agents (ou avertir) pour rester sur le forfait ; ne pas lire le jeton Claude pour le quota.
- **à réfléchir** — Plusieurs comptes (Claude, Codex) par utilisateur : nouvelles conversations réparties sur le compte qui a le plus de marge, une seule jauge de quota restant total.

## Fiabilité

- **à faire** — Bug : réponse tardive perdue après 30 min sans nouvelles.

## Architecture serveur / client

- **à faire** — Séparer serveur et client : un serveur (service système, démarre avec la machine) fait tourner les agents ; une seule interface web responsive (celle de mobile.bettervibes.app, sur Vercel) pour mobile et desktop, connectée à son serveur ; Tauri devient une coquille qui lance/détecte le serveur local et s'y branche ; installeur avec option « serveur seulement ».
- **à faire** — Accès direct au serveur sans Supabase : adresse publique via tunnel Cloudflare (HTTPS, aucun port ouvert) avec authentification solide ; connecteur MCP branché directement dessus ; accès aux sites locaux de la machine. Alternative embarquée : iroh (pair-à-pair en Rust). Supabase ne garde que comptes et historique.
- **à réfléchir** — Répartition entre machines (mini PC toujours allumé pour les agents, gros PC pour le GPU) : Better Vibes choisit la machine.

## Distribution

- **à faire** — Builds Mac par GitHub Actions (tauri-action) avec mise à jour automatique, signés par un certificat auto-signé stocké dans les secrets, pour que le trousseau macOS ne redemande plus le mot de passe à chaque version.
