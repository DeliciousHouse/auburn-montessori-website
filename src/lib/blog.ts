import { getCollection } from 'astro:content';

export const getPosts = async () =>
  (await getCollection('blog')).sort(
    (a, b) => b.data.pubDate.valueOf() - a.data.pubDate.valueOf() || a.id.localeCompare(b.id)
  );

// Dates in posts have no time, so they are read as UTC. Format in UTC or they show a day early.
export const formatDate = (date: Date) =>
  date.toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'UTC' });
