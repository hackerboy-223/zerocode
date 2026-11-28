# ZeroCode Web

Interface web responsive, mobile-first, connectée au même service ZeroCode Cloud que Desktop et TUI.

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

Le résultat statique est généré dans `web/dist` et peut être déployé gratuitement sur Vercel, Netlify ou Cloudflare Pages (répertoire racine : `web`, commande : `npm run build`, sortie : `dist`).

## Périmètre actuel

- Connexion et création de compte via `/v1/auth/login` et `/v1/auth/register`.
- Renouvellement de session via `/v1/auth/refresh`.
- Chat Cloud en streaming via `/v1/chat/completions`.
- Historique local au navigateur.
- Session conservée uniquement dans `sessionStorage` (effacée à la fermeture de l'onglet).
- Interface mobile-first avec navigation latérale et thème sombre aligné sur Desktop.

Le navigateur ne peut pas accéder aux fichiers locaux, au terminal, aux processus ou aux outils de workspace du Desktop. Ces fonctions nécessitent un agent d'exécution distant dédié et ne sont pas simulées ici. Le serveur Cloud doit autoriser l'origine du déploiement via CORS pour les appels navigateur.