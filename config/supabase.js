import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

export const SUPABASE_URL = 'https://dmmqrwucuqwpejdjvymn.supabase.co';
export const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRtbXFyd3VjdXF3cGVqZGp2eW1uIiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTYyNzc5MjYsImV4cCI6MjExMTg1MzkyNn0.o6dkLp7l6jxQXFoS7mhzvOuMrepyhCA0vHcmbpZGNZk';

export const isConfigured = () =>
  SUPABASE_URL.startsWith('https://') && !SUPABASE_URL.includes('PASTE_YOUR');

export const supabase = isConfigured()
  ? createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
  : null;

export function onNetworkChange(callback) {
  const notify = () => callback(navigator.onLine);
  window.addEventListener('online', notify);
  window.addEventListener('offline', notify);
  notify();
}
