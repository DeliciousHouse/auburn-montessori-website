export function validateContact(value) {
  if (!value || typeof value !== 'object' || typeof value.email !== 'string' || typeof value.phone !== 'string') return null;
  const email = value.email;
  if (email.length > 254 || !/^[A-Za-z0-9_+-]+(?:\.[A-Za-z0-9_+-]+)*@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/.test(email)) return null;
  if (!/^\+1[2-9]\d{9}$/.test(value.phone)) return null;
  return { email, phone: value.phone };
}

export async function loadContact(fetcher = fetch) {
  try {
    const response = await fetcher('/inquiry-contact.json', { cache: 'no-store', signal: AbortSignal.timeout(10000) });
    if (!response.ok) return null;
    return validateContact(await response.json());
  } catch {
    return null;
  }
}

export function tourMailto(contact, fields) {
  const validated = validateContact(contact);
  if (!validated) throw new Error('Inquiry contact unavailable');
  const { parentName, childName, email, phone, childDob, message } = fields;
  const subject = encodeURIComponent(`Tour request – ${parentName || 'Auburn Montessori School'}`);
  const lines = [
    "I would like to schedule a tour of Auburn Montessori School - The Children's House.",
    'Available tour times: Mondays and Tuesdays between 2:00pm and 3:00pm',
    'If these times do not work for us, we will include an alternate time in the message.',
    '',
    'Parent/Guardian Name: ' + parentName,
    "Child's Name: " + childName,
    'Email: ' + email,
    'Phone: ' + phone,
    childDob ? "Child's Date of Birth: " + childDob : '',
    message ? '\nMessage:\n' + message : ''
  ];
  return `mailto:${validated.email}?subject=${subject}&body=${encodeURIComponent(lines.filter(Boolean).join('\n'))}`;
}
