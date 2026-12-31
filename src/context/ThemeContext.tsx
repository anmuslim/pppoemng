import { isEmbedded, onParentMessage } from '../embed.ts';
import React, { createContext, useContext, useEffect, useState } from 'react';

type Theme = 'light' | 'dark';

/** Di dalam Whusnet tema mengikuti Whusnet; disimpan terpisah supaya pilihan tema login langsung tidak tertimpa. */
const themeStore = () => (isEmbedded ? sessionStorage : localStorage);

interface ThemeContextType {
  theme: Theme;
  toggleTheme: () => void;
}

const ThemeContext = createContext<ThemeContextType>({
  theme: 'dark',
  toggleTheme: () => {},
});

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = themeStore().getItem('pppoe_theme');
    if (saved === 'light' || saved === 'dark') return saved;
    // Default to dark for professional network / Winbox dashboard vibe
    return 'dark';
  });

  useEffect(() => {
    themeStore().setItem('pppoe_theme', theme);
    const root = document.documentElement;
    if (theme === 'dark') {
      root.classList.add('dark');
      root.style.colorScheme = 'dark';
    } else {
      root.classList.remove('dark');
      root.style.colorScheme = 'light';
    }
  }, [theme]);

  useEffect(
    () =>
      onParentMessage('gaman:theme', (d) => {
        if (d.theme === 'light' || d.theme === 'dark') setTheme(d.theme);
      }),
    []
  );

  const toggleTheme = () => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  };

  return <ThemeContext.Provider value={{ theme, toggleTheme }}>{children}</ThemeContext.Provider>;
};

export const useTheme = () => useContext(ThemeContext);
