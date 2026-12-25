# CamMirror web : la caméra de l'iPhone en direct sur un autre écran

Une simple page web. Rien à installer, rien qui expire. L'iPhone qui filme ouvre la page dans Safari, et n'importe quel autre appareil (iPad, autre iPhone, Mac, PC) ouvre la même page pour regarder.

## Comment ça marche, et le compromis

- La page est hébergée gratuitement en **HTTPS** (GitHub Pages). Safari exige le HTTPS pour donner accès à la caméra.
- La vidéo passe en **WebRTC, directement d'un appareil à l'autre**. Sur le même Wi-Fi, elle ne sort pas de la maison.
- Pour que les deux appareils se trouvent, ils échangent quelques messages au démarrage via un service public gratuit (PeerJS). C'est le seul point qui dépend d'internet : **il faut une connexion internet pour démarrer**, et si ce service gratuit est en panne, la connexion ne se fait pas (rare). Une fois connectés, l'image continue même si ce service tombe.
- Bonus : ça marche aussi quand les deux appareils ne sont pas sur le même Wi-Fi (dans la plupart des cas).
- Un **code privé** (ex. `k7m2-p9xq-4tbn`) est créé à la première ouverture et inclus dans le lien. Seuls les appareils qui ont ce lien peuvent voir la caméra.

Alternative écartée : un petit serveur local à la maison. Pas besoin d'internet, mais il faut un ordinateur allumé et un certificat HTTPS à gérer : bien plus compliqué au quotidien.

## Mise en ligne (une seule fois, 5 minutes, par Lucio)

1. Sur github.com, crée un dépôt **public** nommé `cammirror` (bouton **New**).
2. **Add file > Upload files**, glisse tous les fichiers de ce dossier (`index.html`, `app.js`, `style.css`, `peerjs.min.js`, `icon-180.png`), puis **Commit changes**.
3. **Settings > Pages** : Source **Deploy from a branch**, branche **main**, dossier **/ (root)**, **Save**.
4. Une minute plus tard, la page est à `https://TON-PSEUDO.github.io/cammirror/`.

Le dépôt public ne contient que le code de la page, aucun code privé ni image.

## Première utilisation (une seule fois)

1. Ouvre `https://TON-PSEUDO.github.io/cammirror/` dans Safari. La page crée ton code privé et affiche un lien du type `…/cammirror/?c=k7m2-p9xq-4tbn`.
2. Envoie **ce lien complet** (Messages, AirDrop) à chaque appareil : l'iPhone qui filme, l'iPad, l'autre iPhone…
3. Sur chaque appareil : ouvre le lien dans Safari, puis **Partager > Sur l'écran d'accueil**. Une icône CamMirror apparaît, comme une app.
4. Ouvre l'icône et choisis **Filmer** (iPhone qui filme) ou **Regarder** (les autres). Le choix est retenu.
5. Sur l'iPhone qui filme, accepte l'accès à la caméra. Pour qu'il ne redemande plus : **Réglages > Apps > Safari > Caméra > Autoriser**.

## Au quotidien

1. iPhone qui filme : toucher l'icône CamMirror.
2. Écran (iPad ou autre iPhone) : toucher l'icône CamMirror.
3. L'image arrive toute seule en quelques secondes. Si l'iPhone qui filme est relancé, l'écran se reconnecte seul.

Plusieurs écrans peuvent regarder en même temps.

Sur l'écran, touche l'image pour afficher les boutons : **Miroir**, **180°**, **Remplir / Ajuster**, **Plein écran** (iPad et ordinateur). Sur l'iPhone qui filme, on choisit la qualité (540p, 720p, 1080p) ; passe en 540p si ça saccade. Le bouton ⚙︎ permet de changer le rôle d'un appareil ou de renvoyer le lien.

## Bon à savoir

- **L'iPhone qui filme doit garder la page à l'écran.** iOS coupe la caméra en arrière-plan ; au retour sur la page, elle redémarre seule. La page empêche la mise en veille (iOS 16.4+). Branche-le pour les longues sessions.
- **Pas d'image ?** Vérifie que les deux appareils ont internet, et qu'ils ont bien le même lien (même code). Certains Wi-Fi d'hôtel ou d'entreprise bloquent le pair à pair.
- **Nouvel appareil** : renvoie-lui le lien depuis ⚙︎ > « Copier le lien pour un autre appareil ».
- La latence est en général un peu plus faible qu'avec l'app native (vidéo compressée en H.264 au lieu d'images JPEG).
