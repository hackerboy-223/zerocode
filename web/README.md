# ZeroCode Web

Interface web responsive de **ZeroCode**, un agent IA polyvalent conçu par H@CKERBOY. L’application propose deux espaces distincts : **Chat** pour les demandes générales et **LUPUS** pour les missions sur un dossier de projet choisi.

## Développement

```bash
cd web
npm install
npm run dev
```

## Build

```bash
npm install
npm run build
```

Le résultat statique est généré dans `web/dist`. Pour Vercel : répertoire racine `web`, commande `npm run build`, sortie `dist`.

## Chat

- Réponses en streaming SSE avec arrêt, conservation du texte partiel et erreurs réseau séparées des messages.
- Routage vers les modèles publiés par ZeroCode Cloud. Le sélecteur affiche l’alias, le fournisseur, les capacités et la fenêtre de contexte lorsqu’elle est renseignée par l’administration.
- Historique local pour les invités et synchronisation Cloud versionnée pour les comptes connectés, avec détection des conflits entre appareils.
- Recherche plein texte, renommage, archivage, épinglage, dossiers et tags.
- Modification d’un prompt avec remplacement explicite des réponses suivantes, régénération et suppression des messages.
- Rendu Markdown, tableaux, formules, coloration syntaxique et copie des blocs de code.
- Pièces jointes : texte/code, extraction de texte PDF et images JPG/PNG/WebP compressées. En mode invité, les fichiers restent en mémoire dans l’onglet et disparaissent avec la session ; pour les comptes connectés, ils sont conservés dans IndexedDB sur l’appareil et peuvent être synchronisés avec la conversation Cloud.
- Export Markdown et JSON, avec le contenu des fichiers disponibles.
- Presets de prompts conservés localement et séparés entre Chat et LUPUS.

### Raccourcis

| Raccourci | Action |
|---|---|
| `Ctrl/Cmd + K` | Rechercher une conversation |
| `Ctrl/Cmd + Shift + O` | Nouvelle conversation |
| `Ctrl/Cmd + /` | Placer le curseur dans la zone de saisie |
| `Entrée` | Envoyer |
| `Shift + Entrée` | Ajouter une nouvelle ligne |
| `Échap` | Fermer les menus et panneaux ouverts |

Les sessions invitées sont temporaires et ne synchronisent pas l’historique. Un compte connecté est nécessaire pour retrouver les conversations sur plusieurs appareils.

## LUPUS

LUPUS est l’agent de travail orienté projet. Il utilise la File System Access API du navigateur pour explorer, lire, rechercher et préparer des modifications dans le dossier explicitement ouvert.

- Les outils visibles sont limités à `list_files`, `read_file`, `search_files` et `write_file`.
- Chaque écriture demande une confirmation explicite dans l’interface.
- Les résultats d’outils sont présentés dans des cartes avec état, durée et aperçu.
- Les missions et le dossier connecté restent en mémoire de l’onglet ; ils ne sont pas synchronisés dans l’historique Cloud.

LUPUS ne dispose pas d’un terminal distant et n’exécute pas de commandes shell, tests, builds ou déploiements. Ne lui attribue pas ces capacités.

## Accès au projet et sécurité

Sur ordinateur, ouvre ZeroCode dans un navigateur compatible (Chrome ou Edge récent), puis clique sur **Ouvrir un dossier de projet** et accorde l’accès demandé. Le dossier reste sous le contrôle du navigateur et de l’utilisateur.

Les secrets et dossiers sensibles (dont `.env`, `.git`, clés privées, `.ssh`, dépendances et artefacts de build) sont exclus des outils de LUPUS. Les fichiers modifiés sont limités à 150 Ko et chaque écriture demande une validation humaine.

La File System Access API n’est pas prise en charge uniformément sur les navigateurs et appareils mobiles. Si le sélecteur de dossier n’est pas disponible, utilise la version Desktop/TUI pour travailler avec le runtime local complet.

Les requêtes d’inférence et les pièces jointes explicitement choisies pour une conversation sont envoyées à ZeroCode Cloud. Le contenu d’un dossier connecté par LUPUS n’est pas téléversé automatiquement.
