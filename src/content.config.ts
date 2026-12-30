import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

const blog = defineCollection({
  loader: glob({ pattern: '*.md', base: './src/content/blog' }),
  schema: ({ image }) => z.object({
    title: z.string(),
    description: z.string().max(160),
    pubDate: z.coerce.date(),
    image: image().optional(),
    imageAlt: z.string().optional(),
    imageIsAi: z.boolean().optional()
  }).refine((post) => !post.image || post.imageAlt, 'A post with an image needs imageAlt')
});

export const collections = { blog };
