import { createRoot } from 'react-dom/client';
import { App } from './App';
import { store } from './store';

createRoot(document.getElementById('root')!).render(<App />);
void store.init();
