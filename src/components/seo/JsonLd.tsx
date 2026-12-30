/**
 * Server-rendered JSON-LD script tag(s).
 *
 * `<` is escaped as a unicode escape so copy containing "</script>" (or any
 * markup) can never break out of the script element. Pass one schema
 * object or an array of them; each becomes its own script tag.
 */
export function JsonLd({ data }: { data: object | object[] }) {
  const items = Array.isArray(data) ? data : [data];
  return (
    <>
      {items.map((item, i) => (
        <script
          key={i}
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify(item).replace(/</g, "\\u003c"),
          }}
        />
      ))}
    </>
  );
}
