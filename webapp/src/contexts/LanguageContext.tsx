/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useEffect, useState, type ReactNode } from "react";
import fr from "../locales/fr";
import { uiMessages } from "../utils/adminDomTranslations";
import pt from "../locales/pt";
import type { Language } from "../types";

const dictionaries = { fr, ...uiMessages } as Record<Language, Record<string, string>>;

function normalizeLanguage(value: string | null): Language {
  return value === "fr" || value === "en" || value === "pt" ? value : "pt";
}

export const LanguageContext = createContext({
  language: "pt" as Language,
  setLanguage: (language: Language) => {
    void language;
  },
  t: pt as Record<string, string>,
});

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [language, setLanguage] = useState<Language>(() =>
    normalizeLanguage(localStorage.getItem("ak_language")),
  );
  const t = dictionaries[language];
  useEffect(() => {
    document.documentElement.lang = language;
  }, [language]);

  const update = useCallback((next: Language) => {
    const normalized = normalizeLanguage(next);
    localStorage.setItem("ak_language", normalized);
    setLanguage(normalized);
  }, []);

  return (
    <LanguageContext.Provider value={{ language, setLanguage: update, t }}>
      {children}
    </LanguageContext.Provider>
  );
}
