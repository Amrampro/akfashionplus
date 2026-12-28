# Moloni ON : mise en service d'AK Fashion Plus

Cette procédure concerne l'API et l'administration web. Toutes les commandes npm s'exécutent depuis le répertoire de l'API. Les simulations locales ne valident pas les droits de la clé réelle, l'émission ni le traitement fiscal.

## 1. Déployer sans émission

1. Relever les dernières références déjà facturées et convenir avec le comptable de la date de bascule. Ne pas facturer une même vente via deux systèmes.
2. Préparer la sauvegarde et tester sa restauration sur une base séparée. Ne jamais importer `database.sql` sur la base existante. Vérifier la disponibilité de `mysqldump` (ou `DB_DUMP_BIN`), les droits de sauvegarde et l'espace disque.
3. La production doit déjà porter le marqueur `commercial_014`. Un push sur `main` exécute les tests, construit le web, puis lance `npm run db:migrate -- --existing-only` avant le déploiement. Le script sauvegarde dans `~/.akfashionplus/backups` avant toute migration manquante et ne rejoue pas le socle historique. Pour chaque évolution, ajouter le fichier SQL et son marqueur dans `increments` de `api/scripts/migrate.mjs`. Si la variable GitHub `ENABLE_DB_MIGRATIONS` vaut explicitement `false`, il faut importer manuellement les incréments manquants (ici `api/migrations/commercial_015.sql` puis `api/migrations/commercial_016.sql`) avant de relancer le déploiement. Une sauvegarde échouée ou une version manquante bloque la publication. Le workflow ne remplace ni le fichier .env ni les fichiers utilisateurs.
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
- Sous **Configuration fiscale**, importer le catalogue. Faire valider par le comptable les séries FR et NC, les moyens de paiement, la base de prix et chaque opération utilisée au Portugal. Enregistrer et relever la version. Chaque nouvel import impose de sauvegarder à nouveau après vérification.
- Reporter cette version dans `MOLONI_INVOICE_FISCAL_REVISION`. Lancer `npm run moloni:check`. Ce contrôle en lecture seule vérifie le catalogue PT, les prix TTC, Stripe et les règles portugaises (23 % et M13). Traiter les lignes `[BLOQUE]` (code de sortie 1) et examiner chaque ligne `[REVUE]`. Un code 0 ne valide ni la fiscalité, ni les droits d'écriture, ni la couverture du catalogue.
- Lancer `npm run moloni:check -- --entities` pour compter les liens des variantes actives, des profils de facturation PT et des fournisseurs PT. Le diagnostic vérifie le client générique Moloni (actif, par défaut, PT, sans numéro fiscal). Si `MOLONI_CONSUMER_CUSTOMER_ID` est vide, il recherche son identifiant sans l'enregistrer. Un profil de facturation nominatif doit toujours avoir son propre lien. Vérifier séparément les articles de service sans stock : ports de vente et d'achat, locations, cautions et cadeaux.
- La préparation des factures-reçus exige un pays de livraison ou de guichet explicitement PT et un profil de facturation PT si présent. Aucun pays de secours ni règle AO n'est utilisé. Aucun contrôle régional automatique : vérifier le territoire avant toute activation. Le mode brouillon permet la revue des articles d'occasion ; en mode émission, la commande entière reste bloquée pour contrôle manuel si un article nécessite M13. Ne pas émettre en parallèle dans deux systèmes.

### Paramétrage à respecter pour les prochains blocs

Consignes du comptable pour les ventes nationales, à contrôler avant émission. Ce tableau ne vaut pas enregistrement dans Moloni ON.

| Cas | Paramètre et contrôle à effectuer |
| --- | --- |
| Neuf, Portugal continental | `PT.sale` : régime normal, 23 % pour les articles concernés (vêtements et accessoires). Sélectionner le taux par sa valeur et sa zone dans le catalogue de l'entreprise, jamais un identifiant fictif. Vérifier la base HT/TTC et le total réellement encaissé. |
| Occasion admissible achetée à un particulier | `PT.second_hand` : vérifier le motif `M13` (« Regime da margem de lucro - Bens em segunda mão »). Pas de TVA détaillée sur la facture client ; ce n'est pas une exonération générale. Le motif ne calcule pas la TVA sur la marge. |
| Justificatifs et marge | Conserver le registre d'achat (vendeur, date, preuve, article, quantité, coût unitaire) et le lien entre chaque unité ou lot et sa revente. Maintenir l'ajout manuel au catalogue par l'administrateur. Ne pas déduire l'éligibilité du seul état du produit. En cas d'achat non justifié ou de coût non attribuable, faire contrôler avant émission. |
| Autres cas | Ne pas extrapoler aux ventes en Angola, aux régions autonomes, aux locations, cautions, cadeaux ou frais de transport. Confirmer les règles applicables séparément. |

Contrôles en lecture seule : `npm run moloni:check -- --catalog` puis `npm run moloni:check -- --series`. Pour `AKF2027`, la date de début enregistrée auprès de l'AT et dans Moloni est le 31/12/2026 (FT, FR et NC, premier numéro 1). Vérifier les codes AT et les droits WSE (séries) et WFA (factures). Le contrôle complet reste `npm run moloni:check`.

L'API interdit l'émission avant le 01/01/2027 à 00:00, heure de Lisbonne. En mode `issue`, la file attend cette date sans consommer de tentatives. Un brouillon antérieur ne doit pas être finalisé par l'application. Cette limite ne déclenche aucune activation et ne contrôle pas les opérations manuelles dans Moloni ON. Garder le mode `off` jusqu'à validation.

Références : [régime des biens d'occasion](https://diariodarepublica.pt/dr/legislacao-consolidada/decreto-lei/1996-835637613), [motif M13, page 4](https://info.portaldasfinancas.gov.pt/pt/apoio_ao_contribuinte/Negocios/Faturacao/Regras_mecanismos_comunicacao/e_Fatura/e_Fatura_Comunicacao_elementos_docs_faturacao_2022_seguintes/Documents/Tabela_Codigos_Motivo_Isencao.pdf#page=4), [droits du sous-utilisateur AT](https://www.molonion.pt/help/customer-area/tax-authority/how-to-create-a-new-user-on-the-ta-website).

### Régularisation des lots initiaux d'occasion

Dans **État des stocks → Stocks initiaux à régulariser**, ouvrir la fiche de la variante. Renseigner les données réelles de l'achat initial et joindre la preuve privée (PDF, JPEG ou PNG, 5 Mo maximum). Un même dossier doit justifier **toutes les pièces du lot initial au même prix et aux mêmes conditions**, y compris les pièces déjà sorties. Si plusieurs acquisitions sont mélangées, ne pas utiliser de prix moyen fictif ni recréer une réception. Sans lot initial, ne pas en inventer.

Le dossier reste en attente, modifiable avec un nouveau justificatif, sans valorisation jusqu'à la confirmation explicite du coût et du régime avec le comptable. La validation M13 de ce parcours est limitée aux acquisitions PT auprès d'un particulier non assujetti ou d'un revendeur sous régime de la marge. Le choix « M13 non retenu » valorise le lot mais ne permet pas sa synchronisation M13. En cas de doute, laisser en attente. L'accès aux justificatifs exige les droits achats et stock, les écritures exigent aussi le droit d'ajustement.

La décision est journalisée et définitive. Elle ne modifie ni quantités, ni réservations, ni allocations historiques de coûts, ni règles d'émission. Un lot épuisé peut être documenté sans reconstituer le stock. Une validation M13 met la fiche en attente de synchronisation ; l'envoi exige un stock positif intégralement couvert par le lot validé. Aucune facture n'est déclenchée ici.

### Synchronisation automatique du catalogue AK vers Moloni ON

La migration `api/migrations/commercial_016.sql` ajoute une file vide. Aucune reprise en masse des produits existants. La création, la modification ou la réactivation d'un produit ou d'une variante active à la vente met les variantes concernées en file. Plusieurs modifications d'une même variante se remplacent. Aucun envoi de stock, de justificatif, de fiche client, de location seule ou de facture par ce traitement. L'archivage ne supprime pas la fiche distante.

L'API traite une variante toutes les 15 secondes environ, si la liaison et `MOLONI_ENTITY_WRITES_ENABLED` sont actifs. Le mode de facturation reste indépendant. Les règles PT enregistrées et la version fiscale du serveur doivent correspondre. Le prix de la variante prime sur celui du produit ; un champ vide hérite du produit, un zéro bloque l'automatisation. Les prix de vente TTC sont convertis selon la règle de la fiche. Les nouveaux articles utilisent les options actives uniques « Categoria de produto predefinida » et « Unidade ». Les fiches existantes conservent leur catégorie et leur unité.

Dans **Moloni ON → Fiches**, consulter l'état et le motif par variante. Après un incident temporaire, nouvelles tentatives après 1, 2, 4, 8 puis 16 minutes. Au blocage définitif, une notification est envoyée aux administrateurs actifs. Corriger le produit ou son dossier M13, ou vérifier puis confirmer la fiche manuellement après résolution du conflit. Le journal conserve les tentatives. Pour simuler la préparation d'une variante sans écriture depuis l'API : `npm run moloni:check -- --entities --product=51` (remplacer 51 par l'identifiant local).

### Contrôle M13 avant synchronisation

Dans **Moloni ON → Fiches → Contrôle M13**, rechercher la référence. Chaque variante de seconde main active à la vente indique le lot initial, si présent, et ses blocages. La liste générale reprend ces contrôles. « Lot vérifié » ne valide ni le reste du catalogue fiscal ni l'émission. Le contrôle utilise le stock physique, y compris les réservations ; une réservation normale ne constitue pas un écart. Un lot épuisé, un autre lot encore en stock, un justificatif manquant ou altéré et un coût incohérent empêchent l'envoi.

Le diagnostic en lecture seule `npm run moloni:check -- --entities --m13` regroupe les identifiants locaux par motif. Les motifs se cumulent ; le total de variantes bloquées ne compte chaque variante qu'une fois. L'aperçu et l'envoi refont le contrôle côté serveur, sans reprendre les résultats affichés par le navigateur.

## 3. Valider avant l'ouverture

1. Sur une installation isolée avec une société de test autorisée, ouvrir uniquement les droits nécessaires pour **Fiches** et associer les articles, clients et fournisseurs. Le mode `draft` crée de vrais brouillons distants. Ne pas le tester avec le trafic de la boutique.
2. Contrôler une vente payée : une seule référence, client, dates, TVA ou motif, total, livraison et règlements. Vérifier séparément les cas utilisés (Angola, avoirs, achats, cartes cadeaux, locations). Un achat ou un avoir crée un brouillon à vérifier. Les interrupteurs d'écriture des fiches et achats sont indépendants du mode des ventes.
3. Après validation du comptable et accord explicite du responsable, fixer `MOLONI_ISSUE_APPROVAL` à l'identifiant de société suivi de deux-points et de la version approuvée, sans espaces. Régler `MOLONI_INVOICE_MODE=issue`, redémarrer et refaire le contrôle. Ce réglage serveur autorise les choix de l'administration ; il ne suffit pas à lui seul pour émettre. La migration `commercial_019` ne programme aucune facture.
4. Dans **Finances > Moloni ON > Suivi Moloni**, contrôler la société, la série FR et la version fiscale. **Désactivée** arrête les nouvelles mises en file et les relances. **Programmée** démarre à minuit à Lisbonne à la date confirmée (au plus tôt le 01/01/2027). **Activée** démarre à la confirmation, jamais avant cette limite. Toute nouvelle activation exclut les paiements antérieurs à son démarrage. La décision persiste en base, avec son auteur et sa date. Un changement de version fiscale bloque la décision précédente. Vérifier le résultat après actualisation et avec `npm run moloni:check`.
5. Seules les commandes éligibles entrent dans le circuit d'émission. Pour Stripe, le contrôle se base sur la date du débit réussi, pas sur la date de livraison du webhook. En cas d'heure invérifiable, rapprocher manuellement les commandes signalées par « unverified Stripe charge time » dans les journaux. Les paiements exclus, y compris les dossiers en cours lors d'un arrêt, ne sont pas repris automatiquement.
6. Sur la première vente réelle autorisée, comparer la référence AK, le numéro Moloni, le PDF client et le règlement. Contrôler le journal et l'absence de doublon. Vérifier avec le comptable les suites à donner côté Moloni. Ne pas émettre de facture fictive pour tester.

## 4. En cas d'incident

- Mettre la liaison en pause dans **Connexion**. Une requête déjà transmise peut aboutir : comparer les références dans les deux systèmes. Pendant la pause, les nouvelles ventes payées restent en file si le mode reste actif et la société configurée. Les PDF distants sont temporairement indisponibles.
- Pour un arrêt prolongé, désactiver aussi les trois écritures, vider l'autorisation et mettre le mode sur `off`. Dans ce mode, les nouvelles ventes ne sont pas mises en file : tenir un relevé manuel et prévoir leur rapprochement. Le changement de mode ne transforme pas les anciens brouillons en factures.
- Rechercher tout envoi incertain dans Moloni avant de le relancer. Ne jamais effacer les liens, réinitialiser une tentative ou restaurer une ancienne base pour annuler un document déjà émis. Si la clé est compromise, la révoquer dans Moloni ON et la renouveler côté serveur.
- Après correction, vérifier les versions, les données en attente et les documents déjà créés, puis reprendre sous surveillance. Ressources : [clés et droits Moloni ON](https://docs.molonion.pt/guides/gettingStarted/apiKeys), [PDF Moloni ON](https://docs.molonion.pt/guides/documents/downloadingDocumentPDF).

## Cautions et cartes KAVULA : documents séparés

La migration `commercial_023` crée un registre vide. Elle ne modifie ni les soldes, ni la programmation FR, ni les opérations passées. Les réglages de `api/.env.example` sont volontairement vides. Les propositions de traitement et le registre des mouvements ne constituent pas une autorisation d’émission.

- Sous **Opérations fiscales**, sélectionner une caution ou une carte. Quand le traitement correspondant sera autorisé, vérifier l’aperçu, la date de l’opération et le justificatif comptable. Une inscription au registre est définitive et ne transmet pas de facture. Une autorisation FT ou FR lance la création d’un brouillon, son contrôle puis sa clôture. Ne pas confirmer si un document a déjà été émis par ailleurs.
- **Caution véritable** : inscrire la garantie séparément. La FR ne reprend que le loyer et les autres éléments imposables de la commande. La confirmation d’une caution relance le contrôle d’une commande en attente de preuve, jamais un paiement. Une restitution ou une indemnité sans prestation ne produit pas automatiquement un avoir ou une vente. Seule une retenue qualifiée de supplément peut faire l’objet d’une FT distincte.
- **Loyer payé en totalité à l’avance** (migration `commercial_024`) : une FR à l’encaissement, puis une FT de solde par article restitué. La FT mentionne la base, la référence et la déduction de l’avance déjà taxée. Le solde est nul, sans deuxième encaissement. La file ne reprend pas les paiements historiques. Sont à contrôler manuellement : acompte externe ou partiel, justificatif manquant à la fin de la journée à Lisbonne, remboursement non rapproché, annulation, litige, écart ou refus du brouillon à zéro. Vérifier la référence `AK-SOLDO-<id de ligne>` et la FR dans Moloni avant toute régularisation. Voir les [questions 6110 à 6115 de l’AT](https://info.portaldasfinancas.gov.pt/pt/apoio_contribuinte/questoes_frequentes/Pages/faqs-00603.aspx).
- **VFM** : enregistrer la qualification justifiée. À l’utilisation, la carte est un moyen de paiement, au même titre que le complément Stripe. La FR porte sur les articles, pas sur la valeur initiale du bon. En cas d’expiration, confirmer l’absence de restitution et le solde réel avant toute FT. **VFU** : FR au transfert uniquement dans le cas approuvé à 23 %, avant toute utilisation. Ne jamais refacturer le même montant à l’utilisation ; ces commandes restent en revue.
- Les commandes bloquées faute de preuve peuvent être revérifiées dans la file FR après inscription. Les documents distincts sont suivis sur la fiche concernée par leur référence `AK-OP-…`. En cas de doute après une interruption, rechercher cette référence dans Moloni ON, sans recréer de document. Les FT ne créent pas un deuxième encaissement : rapprocher le règlement avec le comptable.

**Avant toute activation** : faire confirmer le périmètre et les documents par le comptable, notamment la qualification des bons, le lieu de taxation et le règlement des FT. Pour les cartes, le parcours est limité au consommateur final au Portugal continental sans demande de NIF. Une autorisation ordinaire ne suffit pas : chaque traitement exige sa propre date de début à Lisbonne et son accord `société:révision:versionDesRègles`. Les cas taxables supplémentaires exigent aussi un service sans stock vérifié, lié à la même version, au taux de 23 % et au type de document prévu. Références locales attendues : `AK-S-SUPLEMENTO-PT` (FT), `AK-S-VALIDADE-PT` (FT), `AK-S-VFU-PT` (FR). Ces références ne sont pas des codes fiscaux et ne sont pas créées par le déploiement.
