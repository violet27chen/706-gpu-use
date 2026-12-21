export type ThemeChoice = 'auto' | 'light' | 'dark'

const STORAGE_KEY = 'workshop706_theme'

export function getTheme(): ThemeChoice {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved === 'light' || saved === 'dark' || saved === 'auto') return saved
  } catch {
    /* storage unavailable */
  }
  return 'auto'
}

export function setTheme(choice: ThemeChoice): void {
  try {
    localStorage.setItem(STORAGE_KEY, choice)
  } catch {
    /* storage unavailable */
  }
  applyTheme(choice)
}

export function applyTheme(choice: ThemeChoice): void {
  const root = document.documentElement
  if (choice === 'auto') root.removeAttribute('data-theme')
  else root.setAttribute('data-theme', choice)
}
