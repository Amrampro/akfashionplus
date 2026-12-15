import { useEffect, useMemo, useState, type ReactNode } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { appConfig } from "../../config/app";
import { useLanguage } from "../../hooks/useLanguage";
import { ArrowUpRight, ImageOff, Pause, Play } from "lucide-react";
import FashionScene from "../../components/home/FashionScene";
import "../../components/home/home-motion.css";

type CartProduct = {
  id: number;
  variantId?: number | null;
  slug: string;
  name: string;
  category: string;
  condition: "new" | "second_hand";
  price: number;
  rentPrice?: number;
  rating: number;
  color: string;
  sizes: string[];
  tag: string;
  rentalDeposit?: number;
};
type HomeProduct = {
  id: number;
  slug: string;
  name: string;
  category_name: string;
  condition_type: "new" | "second_hand";
  sale_enabled: boolean;
  rental_enabled: boolean;
  sale_price_eur: number | null;
  sale_price_aoa: number | null;
  rental_price_per_day_eur: number | null;
  rental_deposit_eur?: number | null;
  image_url: string;
  average_rating: number;
  total_reviews: number;
  featured: boolean;
  default_variant_id?: number | null;
};
type GiftCardType = {
  id: number;
  name: string;
  code: string;
  value_eur: number;
  image_url?: string;
};
type Review = {
  rating: number;
  title: string | null;
  comment: string | null;
  first_name: string;
};

const API_URL = appConfig.apiUrl;

function eur(value: number) {
  return new Intl.NumberFormat("fr-FR", {
    style: "currency",
    currency: "EUR",
  }).format(value);
}

function secondaryAmount(value: number, currency: string) {
  return `${new Intl.NumberFormat("fr-FR", {
    maximumFractionDigits: 0,
  }).format(value)} ${currency || "AOA"}`;
}

function toCartProduct(product: HomeProduct): CartProduct {
  const salePrice = Number(product.sale_price_eur || 0);
  const rentalPrice = Number(product.rental_price_per_day_eur || 0);

  return {
    id: product.id,
    variantId: product.default_variant_id || null,
    slug: product.slug,
    name: product.name,
    category: product.category_name,
    condition: product.condition_type,
    price: salePrice || rentalPrice,
    rentPrice: rentalPrice > 0 ? rentalPrice : undefined,
    rentalDeposit: Number(product.rental_deposit_eur || 0),
    rating: Number(product.average_rating || 0),
    color: "#082c8f",
    sizes: ["S", "M", "L"],
    tag: product.featured
      ? "Selection AK"
      : product.condition_type === "second_hand"
        ? "Seconde main"
        : "Nouveau",
  };
}

function handleNav(
  event: React.MouseEvent<HTMLAnchorElement>,
  page: string,
  go: (page: string) => void,
) {
  event.preventDefault();
  go(page);
}

export default function HomePage({
  displayCurrency,
  exchangeRate,
  go,
  onAddToCart,
}: {
  displayCurrency: string;
  exchangeRate: number;
  go: (page: string) => void;
  onAddToCart: (product: CartProduct, mode?: "purchase" | "rental") => void;
}) {
  const { language } = useLanguage();
  const [latestProducts, setLatestProducts] = useState<HomeProduct[]>([]);
  const [featuredProducts, setFeaturedProducts] = useState<HomeProduct[]>([]);
  const [rentalProducts, setRentalProducts] = useState<HomeProduct[]>([]);
  const [giftCards, setGiftCards] = useState<GiftCardType[]>([]);
  const [favoriteIds, setFavoriteIds] = useState<number[]>([]);
  const [reviews, setReviews] = useState<Array<Review & { product: string }>>(
    [],
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();

    queueMicrotask(() => {
      if (!controller.signal.aborted) {
        setLoading(true);
        setError("");
      }
    });

    Promise.all([
      fetch(`${API_URL}/products?limit=8&lang=${language}`, {
        signal: controller.signal,
      }).then((response) => response.json()),
      fetch(`${API_URL}/products?limit=8&featured=1&lang=${language}`, {
        signal: controller.signal,
      }).then((response) => response.json()),
      fetch(`${API_URL}/products?limit=4&rental=1&lang=${language}`, {
        signal: controller.signal,
      }).then((response) => response.json()),
      fetch(`${API_URL}/gift-card-types`, { signal: controller.signal }).then(
        (response) => response.json(),
      ),
    ])
      .then(
        async ([
          latestPayload,
          featuredPayload,
          rentalPayload,
          giftCardPayload,
        ]) => {
          if (latestPayload.success === false)
            throw new Error(latestPayload.message || "Catalogue indisponible");
          const latest = latestPayload.data || [];
          const featured =
            featuredPayload.success === false ? [] : featuredPayload.data || [];
          const rentals =
            rentalPayload.success === false ? [] : rentalPayload.data || [];
          setLatestProducts(latest);
          setFeaturedProducts(
            featured.length
              ? featured
              : latest.filter((product: HomeProduct) => product.featured),
          );
          setRentalProducts(rentals);
          setGiftCards(
            giftCardPayload.success === false ? [] : giftCardPayload.data || [],
          );

          const reviewSources = latest.slice(0, 3);
          const loadedReviews = await Promise.all(
            reviewSources.map((product: HomeProduct) =>
              fetch(`${API_URL}/products/${product.slug}?lang=${language}`, {
                signal: controller.signal,
              })
                .then((response) => response.json())
                .then((payload) =>
                  (payload.data?.reviews || [])
                    .slice(0, 1)
                    .map((review: Review) => ({
                      ...review,
                      product: product.name,
                    })),
                )
                .catch(() => []),
            ),
          );
          setReviews(loadedReviews.flat());
        },
      )
      .catch((requestError) => {
        if (requestError.name === "AbortError") return;
        setError(
          "Impossible de charger les donnees de la Home depuis la base. Verifiez que l'API est lancee.",
        );
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => controller.abort();
  }, [language]);

  useEffect(() => {
    const token = localStorage.getItem("ak_auth_token");
    if (!token) return;

    fetch(`${API_URL}/favorites`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then((response) => response.json())
      .then((payload) => {
        if (payload.success !== false) {
          setFavoriteIds(
            (payload.data || []).map((item: { product_id: number }) =>
              Number(item.product_id),
            ),
          );
        }
      })
      .catch(() => undefined);
  }, []);

  async function toggleFavorite(productId: number) {
    const token = localStorage.getItem("ak_auth_token");
    if (!token) {
      go("login");
      return;
    }

    const isFavorite = favoriteIds.includes(productId);
    const response = await fetch(`${API_URL}/favorites/${productId}`, {
      method: isFavorite ? "DELETE" : "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.success === false) {
      setError(payload.message || "Impossible de modifier les favoris.");
      return;
    }
    setFavoriteIds((current) =>
      isFavorite
        ? current.filter((id) => id !== productId)
        : [...current, productId],
    );
  }

  const bestSellers = useMemo(() => {
    return [...latestProducts]
      .sort(
        (a, b) => Number(b.average_rating || 0) - Number(a.average_rating || 0),
      )
      .slice(0, 4);
  }, [latestProducts]);

  return (
    <section className="home-page home-immersive">
      <HeroBanner
        displayCurrency={displayCurrency}
        go={go}
        product={featuredProducts[0] || latestProducts[0]}
      />
      <CategoryShowcase go={go} />
      <ProductSection
        emptyText="Aucune nouveaute active n'est disponible dans la base."
        go={go}
        loading={loading}
        onAddToCart={onAddToCart}
        favoriteIds={favoriteIds}
        onToggleFavorite={toggleFavorite}
        products={latestProducts.slice(0, 8)}
        displayCurrency={displayCurrency}
        exchangeRate={exchangeRate}
        title="Nouveautes"
        subtitle="Les derniers articles ajoutes au catalogue AK Fashion Plus."
      />
      <ProductSection
        emptyText="Aucun best seller disponible pour le moment."
        go={go}
        loading={loading}
        onAddToCart={onAddToCart}
        favoriteIds={favoriteIds}
        onToggleFavorite={toggleFavorite}
        products={bestSellers}
        displayCurrency={displayCurrency}
        exchangeRate={exchangeRate}
        title="Produits populaires"
        subtitle="Les pieces les mieux notees et les plus rassurantes pour vos clientes."
      />
      <PromoBanner go={go} />
      <RentalSpotlight
        go={go}
        loading={loading}
        onAddToCart={onAddToCart}
        favoriteIds={favoriteIds}
        onToggleFavorite={toggleFavorite}
        products={rentalProducts}
        displayCurrency={displayCurrency}
        exchangeRate={exchangeRate}
      />
      <CollectionHighlights go={go} />
      <ProductSection
        emptyText="Aucun produit featured n'est marque dans la base."
        go={go}
        loading={loading}
        onAddToCart={onAddToCart}
        favoriteIds={favoriteIds}
        onToggleFavorite={toggleFavorite}
        products={featuredProducts.slice(0, 8)}
        displayCurrency={displayCurrency}
        exchangeRate={exchangeRate}
        title="Selection AK Fashion"
        subtitle="Articles mis en avant grace au champ featured du catalogue."
      />
      <HowItWorks />
      <ResaleBanner displayCurrency={displayCurrency} go={go} />
      <GiftCardsHome giftCards={giftCards} go={go} loading={loading} />
      <ReviewsHome reviews={reviews} />
      <AdvantagesBand />
      <NewsletterSection />
      <AnimatePresence>
        {error && (
          <motion.div
            animate={{ opacity: 1, y: 0 }}
            className="home-error"
            exit={{ opacity: 0, y: -8 }}
            initial={{ opacity: 0, y: 8 }}
          >
            {error}
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

function HeroBanner({
  displayCurrency,
  go,
  product,
}: {
  displayCurrency: string;
  go: (page: string) => void;
  product?: HomeProduct;
}) {
  const reduceMotion = useReducedMotion();
  const { language } = useLanguage();
  const [manualPause, setManualPause] = useState(false);
  const paused = Boolean(reduceMotion) || manualPause;
  const copy = language === "pt" ? {
    tag: "ESTILO. QUALIDADE. VOCÊ.", description: "Uma nova perspetiva sobre o seu estilo. Moda, aluguer e presentes, da Europa a Angola.", shop: "Explorar a loja", collection: "Ver a coleção", selection: "Em destaque", pause: "Pausar animações", play: "Retomar animações", band: ["Moda para cada momento", "Compra e aluguer", "Presentes com significado", "Europa e Angola"]
  } : language === "en" ? {
    tag: "STYLE. QUALITY. YOU.", description: "A fresh perspective on your style. Fashion, rentals and gifts, from Europe to Angola.", shop: "Explore the shop", collection: "View collection", selection: "In the spotlight", pause: "Pause animations", play: "Resume animations", band: ["Style for every moment", "Shop and rent", "Meaningful gifts", "Europe and Angola"]
  } : {
    tag: "LE STYLE. LA QUALITÉ. VOUS.", description: "Une nouvelle perspective sur votre style. Mode, location et cadeaux, de l'Europe à l'Angola.", shop: "Explorer la boutique", collection: "Voir la collection", selection: "À la une", pause: "Mettre les animations en pause", play: "Reprendre les animations", band: ["Le style pour chaque instant", "Achat et location", "Des cadeaux qui comptent", "Europe et Angola"]
  };

  return (
    <section className="home-editorial" data-paused={paused} data-no-translate>
    <div className="home-editorial-hero">
      <FashionScene paused={paused} />
      <motion.div
        animate={{ opacity: 1, y: 0 }}
        className="home-editorial-copy"
        initial={reduceMotion ? false : { opacity: 0, y: 28 }}
        transition={{ duration: 0.65, ease: [0.22, 1, 0.36, 1] }}
      >
        <p className="home-editorial-eyebrow">{copy.tag}</p>
        <h1>AK Fashion<br /><em>Plus</em><span>.</span></h1>
        <p className="home-editorial-description">{copy.description}</p>
        <div className="home-editorial-actions">
          <button onClick={() => go("shop")} type="button">
            {copy.shop}<ArrowUpRight size={19} />
          </button>
          <button className="home-editorial-link" onClick={() => go("new")} type="button">
            {copy.collection}<ArrowUpRight size={17} />
          </button>
        </div>
      </motion.div>
      <div className="home-editorial-bottom">
        <span>EUR / {displayCurrency || "Kwanza"}</span>
        {product && <button className="home-editorial-product" onClick={() => go(`product-${product.slug}`)} type="button">
          {product.image_url && <img src={product.image_url} alt="" />}
          <span><small>{copy.selection}</small><strong>{product.name}</strong></span><ArrowUpRight size={18} />
        </button>}
        <button className="home-motion-toggle" type="button" disabled={Boolean(reduceMotion)} aria-pressed={paused} aria-label={paused ? copy.play : copy.pause} title={paused ? copy.play : copy.pause} onClick={() => setManualPause(!manualPause)}>
          {paused ? <Play size={17} /> : <Pause size={17} />}
        </button>
      </div>
    </div>
    <div className="home-editorial-ribbon"><div className="home-ribbon-track">
      {[0, 1].map((repeat) => <div key={repeat} aria-hidden={repeat === 1}>{copy.band.map((label) => <span key={label}>{label}<span className="home-ribbon-mark">+</span></span>)}</div>)}
    </div></div>
    </section>
  );
}

function CategoryShowcase({ go }: { go: (page: string) => void }) {
  const { language } = useLanguage();
  const [categories, setCategories] = useState<Array<{
    id: number; name: string; description: string | null; image_url: string | null;
  }>>([]);
  const [status, setStatus] = useState("loading");
  const [attempt, setAttempt] = useState(0);
  const [failedImages, setFailedImages] = useState<string[]>([]);
  const copy = language === "pt"
    ? { loading: "A carregar categorias...", error: "Nao foi possivel carregar as categorias.", retry: "Tentar novamente", empty: "Nenhuma categoria disponivel.", image: "Imagem indisponivel" }
    : language === "en"
      ? { loading: "Loading categories...", error: "Categories could not be loaded.", retry: "Try again", empty: "No categories available.", image: "Image unavailable" }
      : { loading: "Chargement des categories...", error: "Impossible de charger les categories.", retry: "Reessayer", empty: "Aucune categorie disponible.", image: "Image indisponible" };

  useEffect(() => {
    const controller = new AbortController();
    fetch(`${API_URL}/categories?lang=${language}`, { signal: controller.signal })
      .then(async (response) => {
        const payload = await response.json();
        if (!response.ok || payload.success === false || !Array.isArray(payload.data)) {
          throw new Error("Categories unavailable");
        }
        if (!controller.signal.aborted) {
          setCategories(payload.data);
          setFailedImages([]);
          setStatus("ready");
        }
      })
      .catch(() => { if (!controller.signal.aborted) setStatus("error"); });
    return () => controller.abort();
  }, [language, attempt]);

  return (
    <MotionSection className="home-section">
      <HomeTitle
        eyebrow="Categories principales"
        title="Accedez directement a vos univers"
      />
      {status === "loading" && <p role="status">{copy.loading}</p>}
      {status === "error" && <p role="status">{copy.error} <button type="button" onClick={() => { setStatus("loading"); setAttempt(attempt + 1); }}>{copy.retry}</button></p>}
      {status === "ready" && categories.length === 0 && <p>{copy.empty}</p>}
      <div className="home-category-grid home-live-categories">
        {categories.map((category) => (
          <motion.button
            key={category.id}
            onClick={() => go("shop")}
            type="button"
            whileHover={{ y: -6 }}
            whileTap={{ scale: 0.985 }}
          >
            {category.image_url && !failedImages.includes(category.image_url) ? (
              <img className="home-category-image" src={new URL(category.image_url, `${API_URL.replace(/\/api\/?$/, "")}/`).href} alt={category.name} loading="lazy" onError={() => setFailedImages((previous) => [...previous, category.image_url!])} />
            ) : <span className="home-category-missing"><ImageOff size={32} aria-hidden="true" /><span>{copy.image}</span></span>}
            <span className="home-category-copy">
              <strong>{category.name}</strong>
              {category.description && <small>{category.description}</small>}
              <i aria-hidden="true">&rarr;</i>
            </span>
          </motion.button>
        ))}
      </div>
    </MotionSection>
  );
}

function ProductSection({
  displayCurrency,
  emptyText,
  exchangeRate,
  go,
  loading,
  onAddToCart,
  favoriteIds,
  onToggleFavorite,
  products,
  subtitle,
  title,
}: {
  displayCurrency: string;
  emptyText: string;
  exchangeRate: number;
  go: (page: string) => void;
  loading: boolean;
  onAddToCart: (product: CartProduct, mode?: "purchase" | "rental") => void;
  favoriteIds: number[];
  onToggleFavorite: (productId: number) => void;
  products: HomeProduct[];
  subtitle: string;
  title: string;
}) {
  return (
    <MotionSection className="home-section home-catalog-section">
      <HomeTitle eyebrow="Catalogue" title={title} subtitle={subtitle} />
      {loading && <HomeProductSkeleton />}
      {!loading && !products.length && (
        <div className="home-empty">{emptyText}</div>
      )}
      {!loading && products.length > 0 && (
        <div className="home-product-grid">
          {products.map((product, index) => (
            <HomeProductCard
              go={go}
              isFavorite={favoriteIds.includes(product.id)}
              key={product.id}
              onAddToCart={onAddToCart}
              onToggleFavorite={onToggleFavorite}
              product={product}
              displayCurrency={displayCurrency}
              exchangeRate={exchangeRate}
              styleDelay={index * 45}
            />
          ))}
        </div>
      )}
    </MotionSection>
  );
}

function HomeProductCard({
  displayCurrency,
  exchangeRate,
  go,
  onAddToCart,
  isFavorite,
  onToggleFavorite,
  product,
  styleDelay,
}: {
  displayCurrency: string;
  exchangeRate: number;
  go: (page: string) => void;
  onAddToCart: (product: CartProduct, mode?: "purchase" | "rental") => void;
  isFavorite: boolean;
  onToggleFavorite: (productId: number) => void;
  product: HomeProduct;
  styleDelay: number;
}) {
  const salePrice = Number(product.sale_price_eur || 0);
  const saleAoa = salePrice * Number(exchangeRate || 0);
  const rentalPrice = Number(product.rental_price_per_day_eur || 0);
  const saleAvailable = Boolean(product.sale_enabled && salePrice > 0);
  const rentalAvailable = Boolean(product.rental_enabled && rentalPrice > 0);

  return (
    <motion.article
      className="home-product-card"
      initial={{ opacity: 0, y: 22 }}
      transition={{ delay: styleDelay / 1000, duration: 0.45 }}
      viewport={{ once: true, amount: 0.15 }}
      whileInView={{ opacity: 1, y: 0 }}
    >
      <a
        href={`/products/${product.slug}`}
        onClick={(event) => handleNav(event, `product-${product.slug}`, go)}
      >
        {product.image_url ? (
          <img loading="lazy" src={product.image_url} alt={product.name} />
        ) : (
          <ProductVisual tone={product.slug} />
        )}
        <span>{product.featured ? "Selection" : "Nouveau"}</span>
      </a>
      <button
        aria-label={isFavorite ? "Retirer des favoris" : "Ajouter aux favoris"}
        className={`home-favorite-button${isFavorite ? " active" : ""}`}
        onClick={() => onToggleFavorite(product.id)}
        type="button"
      >
        <span aria-hidden="true">{isFavorite ? "♥" : "♡"}</span>
      </button>
      <div>
        <p>{product.category_name}</p>
        <h2>{product.name}</h2>
        <small className="home-product-rating">
          ★ {Number(product.average_rating || 0).toFixed(1)} / 5
        </small>
        {saleAvailable && (
          <strong>
            {eur(salePrice)}
            {saleAoa > 0 && (
              <em>{secondaryAmount(saleAoa, displayCurrency)}</em>
            )}
          </strong>
        )}
        {rentalAvailable && <small>Location {eur(rentalPrice)} / jour</small>}
        <div className="home-product-actions">
          <button
            disabled={!saleAvailable}
            onClick={(event) => {
              event.stopPropagation();
              onAddToCart(toCartProduct(product), "purchase");
            }}
            type="button"
          >
            Ajouter au panier
          </button>
          {rentalAvailable && (
            <button
              className="gold"
              onClick={(event) => {
                event.stopPropagation();
                onAddToCart(toCartProduct(product), "rental");
              }}
              type="button"
            >
              Louer
            </button>
          )}
        </div>
      </div>
    </motion.article>
  );
}

function PromoBanner({ go }: { go: (page: string) => void }) {
  return (
    <section className="home-promo-banner">
      <div>
        <p className="eyebrow">Campagne saisonniere</p>
        <h2>Elegance de saison, retrait boutique facilite</h2>
        <p>
          Une selection preparee pour ceremonies, travail, soirees et cadeaux,
          avec paiement securise.
        </p>
      </div>
      <div className="home-promo-card">
        <span>Nouvelle capsule</span>
        <strong>-15%</strong>
        <small>Sur les looks selectionnes</small>
      </div>
      <button onClick={() => go("shop")} type="button">
        Voir la campagne
      </button>
    </section>
  );
}

function RentalSpotlight({
  displayCurrency,
  exchangeRate,
  favoriteIds,
  go,
  loading,
  onAddToCart,
  onToggleFavorite,
  products,
}: {
  displayCurrency: string;
  exchangeRate: number;
  favoriteIds: number[];
  go: (page: string) => void;
  loading: boolean;
  onAddToCart: (product: CartProduct, mode?: "purchase" | "rental") => void;
  onToggleFavorite: (productId: number) => void;
  products: HomeProduct[];
}) {
  return (
    <section className="home-rental-section">
      <div className="home-rental-copy">
        <p className="eyebrow">Location de vetements</p>
        <h2>Portez l'exceptionnel sans forcement l'acheter</h2>
        <p>
          Robes de gala, costumes et accessoires premium avec dates, depot et
          retour controles.
        </p>
        <button onClick={() => go("rental")} type="button">
          Voir les articles a louer
        </button>
      </div>
      <div>
        {loading && <HomeProductSkeleton compact />}
        {!loading && products.length > 0 && (
          <div className="home-rental-grid">
            {products.slice(0, 3).map((product, index) => (
              <HomeProductCard
                go={go}
                isFavorite={favoriteIds.includes(product.id)}
                key={product.id}
                onAddToCart={onAddToCart}
                onToggleFavorite={onToggleFavorite}
                product={product}
                displayCurrency={displayCurrency}
                exchangeRate={exchangeRate}
                styleDelay={index * 45}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function CollectionHighlights({ go }: { go: (page: string) => void }) {
  const collections = [
    [
      "Collection Mariage",
      "Robes, costumes et accessoires ceremonie",
      "rental",
    ],
    ["Soiree & Gala", "Satin, noir, bleu royal et details or", "shop"],
    [
      "Elegance professionnelle",
      "Blazers, chemises, sacs et chaussures",
      "shop",
    ],
    [
      "Tenues traditionnelles",
      "Pieces selectionnees pour evenements familiaux",
      "second-hand",
    ],
  ];

  return (
    <section className="home-section">
      <HomeTitle eyebrow="Collections" title="Selections mises en avant" />
      <div className="home-collection-grid">
        {collections.map(([title, text, page]) => (
          <button key={title} onClick={() => go(page)} type="button">
            <span>AK</span>
            <strong>{title}</strong>
            <small>{text}</small>
          </button>
        ))}
      </div>
    </section>
  );
}

function HowItWorks() {
  return (
    <section className="home-section">
      <HomeTitle
        eyebrow="Comment ca marche ?"
        title="Un parcours simple, adapte a AK Fashion Plus"
      />
      <div className="home-steps">
        {[
          [
            "1",
            "Choisissez votre article",
            "Parcourez le catalogue, les tailles et les couleurs.",
          ],
          [
            "2",
            "Achetez ou louez",
            "Selectionnez achat, location ou revente selon l'article.",
          ],
          ["3", "Payez en ligne", "Stripe et cartes cadeaux AK Fashion Plus."],
          [
            "4",
            "Livraison ou retrait",
            "Livraison ou recuperation au guichet securise.",
          ],
        ].map(([number, title, text]) => (
          <article key={number}>
            <span>{number}</span>
            <h2>{title}</h2>
            <p>{text}</p>
          </article>
        ))}
      </div>
    </section>
  );
}

function ResaleBanner({
  go,
}: {
  displayCurrency: string;
  go: (page: string) => void;
}) {
  return (
    <section className="home-resale-banner">
      <div>
        <p className="eyebrow">Offrir un cadeau</p>
        <h2>
          Choisissez un cadeau pour votre beneficiaire
        </h2>
        <p>
          Choisissez un cadeau lors du paiement. Sa valeur est affichee en euros et en Kwanza selon le taux en vigueur.
        </p>
      </div>
      <button onClick={() => go("user-dashboard")} type="button">
        Decouvrir les cadeaux
      </button>
    </section>
  );
}

function GiftCardsHome({
  giftCards,
  go,
  loading,
}: {
  giftCards: GiftCardType[];
  go: (page: string) => void;
  loading: boolean;
}) {
  const fallback = [
    { id: 1, name: "Kavula", code: "KAVULA", value_eur: 1000 },
    { id: 2, name: "Leticia", code: "LETICIA", value_eur: 500 },
    { id: 3, name: "Senga", code: "SENGA", value_eur: 300 },
    { id: 4, name: "Kimolo", code: "KIMOLO", value_eur: 200 },
    { id: 5, name: "Mwanza", code: "MWANZA", value_eur: 100 },
  ];
  const cards = giftCards.length ? giftCards : fallback;

  return (
    <section className="home-section">
      <HomeTitle
        eyebrow="Cartes cadeaux"
        title="Offrez une carte AK Fashion Plus"
      />
      <div className="home-gift-grid">
        {(loading ? fallback : cards).map((card, index) => (
          <GiftCardPreview
            key={card.id}
            name={card.name}
            referenceSeed={`${card.code}-${card.id}`}
            tone={["gold", "silver", "black"][index % 3]}
            value={Number(card.value_eur || 0)}
          />
        ))}
      </div>
      <button
        className="home-center-button"
        onClick={() => go("gift-cards")}
        type="button"
      >
        Offrir une carte cadeau
      </button>
    </section>
  );
}

function GiftCardPreview({
  name,
  referenceSeed,
  tone,
  value,
}: {
  name: string;
  referenceSeed: string;
  tone: string;
  value: number;
}) {
  const reference = buildGiftCardReference(referenceSeed);

  return (
    <article className={`giftcard-visual home-gift-preview ${tone}`}>
      <div className="giftcard-brand-row">
        <div>
          <span>AK</span>
          <small>Fashion Plus</small>
        </div>
        <div className="giftcard-badge">Carte cadeau</div>
      </div>
      <div className="giftcard-chip-row">
        <i className="giftcard-contactless" />
        <i className="giftcard-chip" />
      </div>
      <div className="giftcard-number">{reference}</div>
      <div className="giftcard-meta-row">
        <div>
          <small>Titulaire</small>
          <strong>Alfredo Kavula</strong>
        </div>
        <div>
          <small>Expire le</small>
          <strong>00/00</strong>
        </div>
      </div>
      <div className="giftcard-bottom-row">
        <h3>{name}</h3>
        <div>
          <small>Solde</small>
          <strong>{eur(value)}</strong>
        </div>
      </div>
    </article>
  );
}

function buildGiftCardReference(seed: string) {
  const digits = Array.from(seed).reduce(
    (value, char) => value + char.charCodeAt(0),
    4609000000000000,
  );
  return String(digits)
    .padEnd(16, "0")
    .slice(0, 16)
    .replace(/(\d{4})(?=\d)/g, "$1 ");
}

function ReviewsHome({
  reviews,
}: {
  reviews: Array<Review & { product: string }>;
}) {
  return (
    <section className="home-section">
      <HomeTitle eyebrow="Avis clients" title="Ce que disent les clientes" />
      {reviews.length ? (
        <div className="home-review-grid">
          {reviews.map((review, index) => (
            <article key={`${review.first_name}-${review.product}-${index}`}>
              <strong>{Number(review.rating || 0).toFixed(1)} / 5</strong>
              <p>
                {review.comment ||
                  review.title ||
                  "Experience AK Fashion Plus validee."}
              </p>
              <small>
                {review.first_name} - {review.product}
              </small>
            </article>
          ))}
        </div>
      ) : (
        <div className="home-empty">
          Aucun avis publie disponible pour la Home.
        </div>
      )}
    </section>
  );
}

function AdvantagesBand() {
  return (
    <section className="home-advantages">
      {[
        ["Paiement securise", "Stripe et cartes cadeaux"],
        ["Livraison & retrait", "Guichet et beneficiaire"],
        ["Qualite controlee", "Articles authentiques"],
        ["Service client", "Suivi commande et location"],
      ].map(([title, text]) => (
        <article key={title}>
          <strong>{title}</strong>
          <span>{text}</span>
        </article>
      ))}
    </section>
  );
}

function NewsletterSection() {
  return (
    <section className="home-newsletter">
      <div>
        <p className="eyebrow">Newsletter</p>
        <h2>Recevez nos nouveautes et offres exclusives</h2>
      </div>
      <form onSubmit={(event) => event.preventDefault()}>
        <input placeholder="Votre adresse email" type="email" />
        <button type="submit">S'inscrire</button>
      </form>
    </section>
  );
}

function HomeTitle({
  eyebrow,
  subtitle,
  title,
}: {
  eyebrow: string;
  subtitle?: string;
  title: string;
}) {
  return (
    <div className="home-title">
      <p className="eyebrow">{eyebrow}</p>
      <h2>{title}</h2>
      {subtitle && <span>{subtitle}</span>}
    </div>
  );
}

function MotionSection({
  children,
  className,
}: {
  children: ReactNode;
  className: string;
}) {
  const reduceMotion = useReducedMotion();

  return (
    <motion.section
      className={className}
      initial={reduceMotion ? false : { opacity: 0, y: 30 }}
      transition={{ duration: 0.6, ease: [0.22, 1, 0.36, 1] }}
      viewport={{ once: true, amount: 0.12 }}
      whileInView={{ opacity: 1, y: 0 }}
    >
      {children}
    </motion.section>
  );
}

function HomeProductSkeleton({ compact = false }: { compact?: boolean }) {
  return (
    <div className={compact ? "home-rental-grid" : "home-product-grid"}>
      {Array.from({ length: compact ? 3 : 4 }).map((_, index) => (
        <div className="home-skeleton-card" key={index}>
          <span />
          <strong />
          <i />
        </div>
      ))}
    </div>
  );
}

function ProductVisual({ tone }: { tone: string }) {
  return (
    <div className={`visual visual-${Math.abs(hashCode(tone)) % 5}`}>
      <span />
      <i />
    </div>
  );
}

function hashCode(value: string) {
  return value.split("").reduce((hash, char) => hash + char.charCodeAt(0), 0);
}
