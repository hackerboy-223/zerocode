# ZeroCode Web

Interface web responsive connectée à ZeroCode Cloud, avec deux espaces indépendants : **Chat** et **LUPUS**.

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

## Espaces

- **Chat** : conversations de discussion, réponses en streaming et historique local du navigateur.
- **LUPUS** : agent de projet séparé, avec boucle d'appels d'outils compatible OpenAI.
- **Explorer** : liste les fichiers et dossiers visibles du projet ouvert.
- **Lire** : ouvre les fichiers texte sélectionnés par LUPUS.
- **Rechercher** : cherche un texte dans le projet ouvert.
- **Écrire** : crée ou remplace un fichier uniquement après confirmation explicite dans l'interface.
- Les missions et le dossier connecté restent en mémoire de l'onglet ; ils ne sont pas envoyés à un stockage de conversations côté serveur.

## Accès au projet et sécurité

LUPUS utilise la File System Access API du navigateur. Sur ordinateur, ouvre ZeroCode dans un navigateur compatible (Chrome ou Edge récent), puis clique sur **Ouvrir un dossier de projet** et accorde l'accès demandé. Le dossier reste sous le contrôle du navigateur et de l'utilisateur.

L'agent ne dispose pas d'un terminal distant et n'exécute pas de commandes shell, tests, builds ou déploiements. Les secrets et dossiers sensibles (dont `.env`, `.git`, clés privées, `.ssh`, dépendances et artefacts de build) sont exclus. Les écritures sont limitées à 150 Ko par fichier et chaque modification demande une validation humaine.

La File System Access API n'est pas prise en charge de façon uniforme par tous les navigateurs ou appareils. Si le sélecteur de dossier n'est pas disponible, utilise la version Desktop/TUI pour travailler avec le runtime local complet. Le navigateur communique avec ZeroCode Cloud uniquement pour les requêtes IA ; Cloud ne reçoit pas le contenu complet du dossier par défaut.

Le service Cloud doit autoriser l'origine du déploiement via CORS pour les appels navigateur.
