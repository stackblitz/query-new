import { redirect } from 'next/navigation';
import { DATABASES_SETTINGS_PATH } from '@/lib/org-config/first-version';

/** Settings → Warehouse became Settings → Databases; kept so old links and bookmarks still land. */
export default function LegacyWarehouseSettingsPage() {
  redirect(DATABASES_SETTINGS_PATH);
}
