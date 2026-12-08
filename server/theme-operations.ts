import { createThemeStore } from './theme-store.ts';
import { createThemeWorkflow } from './theme-workflow.ts';

export const themeWorkflow = createThemeWorkflow({
  themeStoreFor: (store) => createThemeStore(store.directory),
});
