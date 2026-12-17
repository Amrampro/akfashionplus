# Moloni ON : mise en service d'AK Fashion Plus

Cette procédure concerne l'API et l'administration web. Toutes les commandes npm s'exécutent depuis le répertoire de l'API. Les simulations locales ne valident pas les droits de la clé réelle, l'émission ni le traitement fiscal.

## 1. Déployer sans émission

1. Relever les dernières références déjà facturées et convenir avec le comptable de la date de bascule. Ne pas facturer une même vente via deux systèmes.
2. Préparer la sauvegarde et tester sa restauration sur une base séparée. Ne jamais importer `database.sql` sur la base existante. Vérifier la disponibilité de `mysqldump` (ou `DB_DUMP_BIN`), les droits de sauvegarde et l'espace disque.
3. Vérifier la migration `commercial_014` dans `schema_migrations`. Le workflow sur `main` exécute la migration avant le déploiement **seulement** si la variable GitHub `ENABLE_DB_MIGRATIONS` vaut `true`. Sinon, préparer le script et le SQL cumulé de cette version sur le serveur et lancer `npm run db:migrate` avant la bascule. Le script sauvegarde dans `~/.akfashionplus/backups` avant d'appliquer une migration manquante. En cas d'échec, arrêter et examiner l'état des tables avant toute reprise.
4. Mettre la clé dédiée dans la configuration privée du serveur, jamais dans le client, le dépôt, le manuel ou les journaux. Utiliser les droits minimaux et prévoir une échéance de renouvellement. Vérifier l'identifiant de société avec le responsable. Redémarrer l'API après tout changement de configuration.

Réglages initiaux (les champs vides sont à compléter uniquement à l'étape indiquée) :

```dotenv
MOLONI_COMPANY_ID=
MOLONI_API_KEY=
MOLONI_INVOICE_MODE=off
MOLONI_INVOICE_FISCAL_REVISION=
MOLONI_ISSUE_APPROVAL=
MOLONI_ENTITY_WRITES_ENABLED=false
MOLONI_PURCHASE_WRITES_ENABLED=false
MOLONI_CREDIT_WRITES_ENABLED=false
```

## 2. Contrôler en lecture seule

- Renseigner l'identifiant et la clé. Dans **Moloni ON > Connexion**, activer la liaison puis la tester. Vérifier le nom de l'entreprise. La liaison n'est pas le mode d'émission.
- Sous **Configuration fiscale**, importer le catalogue. Faire valider par le comptable les séries FR et NC, les moyens de paiement, la base de prix et chaque opération utilisée au Portugal et en Angola. Ne pas déduire une exonération du seul pays. Enregistrer et relever la version. Chaque nouvel import impose de sauvegarder à nouveau après vérification.
- Reporter cette version dans `MOLONI_INVOICE_FISCAL_REVISION`. Lancer `npm run moloni:check`. Le contrôle lit les données sans modifier les tables ni créer de document. Il exige les règles de vente PT/AO et Stripe pour cette boutique. Traiter les lignes `[BLOQUE]` (code de sortie 1) et examiner chaque ligne `[REVUE]` selon les opérations réellement proposées. Un code 0 ne valide ni la fiscalité, ni les droits d'écriture.
- Vérifier les associations de variantes, le client par défaut pour les ventes sans profil, le pays de retrait si le guichet n'en définit pas et les articles de service sans stock : ports de vente et d'achat, locations, cautions et cadeaux. Les variables sont dans `api/.env.example`. Ne jamais reprendre les identifiants fictifs des tests.

## 3. Valider avant l'ouverture

1. Sur une installation isolée avec une société de test autorisée, ouvrir uniquement les droits nécessaires pour **Fiches** et associer les articles, clients et fournisseurs. Le mode `draft` crée de vrais brouillons distants. Ne pas le tester avec le trafic de la boutique.
2. Contrôler une vente payée : une seule référence, client, dates, TVA ou motif, total, livraison et règlements. Vérifier séparément les cas utilisés (Angola, avoirs, achats, cartes cadeaux, locations). Un achat ou un avoir crée un brouillon à vérifier. Les interrupteurs d'écriture des fiches et achats sont indépendants du mode des ventes.
3. Après validation du comptable et accord explicite du responsable, fixer `MOLONI_ISSUE_APPROVAL` à l'identifiant de société suivi de deux-points et de la version approuvée, sans espaces. Ce réglage volontaire ne remplace pas l'accord. Laisser vide hors émission. Régler `MOLONI_INVOICE_MODE=issue`, redémarrer et refaire le contrôle avant d'accepter du trafic. Vérifier les tâches en attente **avant** le redémarrage : le traitement automatique démarre avec l'API.
4. Sur la première vente réelle autorisée, comparer la référence AK, le numéro Moloni, le PDF client et le règlement. Contrôler le journal et l'absence de doublon. Vérifier avec le comptable les suites à donner côté Moloni. Ne pas émettre de facture fictive pour tester.

## 4. En cas d'incident

- Mettre la liaison en pause dans **Connexion**. Une requête déjà transmise peut aboutir : comparer les références dans les deux systèmes. Pendant la pause, les nouvelles ventes payées restent en file si le mode reste actif et la société configurée. Les PDF distants sont temporairement indisponibles.
- Pour un arrêt prolongé, désactiver aussi les trois écritures, vider l'autorisation et mettre le mode sur `off`. Dans ce mode, les nouvelles ventes ne sont pas mises en file : tenir un relevé manuel et prévoir leur rapprochement. Le changement de mode ne transforme pas les anciens brouillons en factures.
- Rechercher tout envoi incertain dans Moloni avant de le relancer. Ne jamais effacer les liens, réinitialiser une tentative ou restaurer une ancienne base pour annuler un document déjà émis. Si la clé est compromise, la révoquer dans Moloni ON et la renouveler côté serveur.
- Après correction, vérifier les versions, les données en attente et les documents déjà créés, puis reprendre sous surveillance. Ressources : [clés et droits Moloni ON](https://docs.molonion.pt/guides/gettingStarted/apiKeys), [PDF Moloni ON](https://docs.molonion.pt/guides/documents/downloadingDocumentPDF).
