// The addresses the app shows a screen of its own at, each with the title and description a search result shows.
// The build writes them into that page's HTML (vite.config.ts); the app sets the title as the screen opens (App.tsx).

export const HOME_TITLE = 'Antasar Mask - Anonymize project files on your device';

export const PAGES: Record<string, { title: string; description: string }> = {
  'how-it-works': {
    title: 'How it works - Antasar Mask',
    description: 'What happens to your files in Antasar Mask: what gets masked, what isn’t masked, what to check before you share, and the trade-offs.',
  },
};
