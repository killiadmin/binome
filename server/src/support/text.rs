//! Normalisations de texte.

use deunicode::deunicode;

/// Clé de comparaison insensible à la casse, aux accents et aux espaces finaux
/// (équivalent pratique de la collation MySQL `utf8mb4_unicode_ci`).
/// Sert à la collation SQLite `BINOME_CI`.
pub fn ci_key(s: &str) -> String {
    deunicode(s).to_lowercase().trim_end().to_string()
}

/// Caractère invisible ou de mise en forme : contrôles, catégorie Unicode Cf
/// (espaces sans chasse, marques de direction, BOM…) et caractères de remplissage
/// qui s'affichent vides. Dans un pseudo, ils créent un second joueur affiché à
/// l'identique d'un autre (`BINOME_CI` ne les ignore pas).
pub fn is_invisible(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{00AD}'
                | '\u{034F}'
                | '\u{061C}'
                | '\u{115F}'
                | '\u{1160}'
                | '\u{17B4}'
                | '\u{17B5}'
                | '\u{180B}'..='\u{180F}'
                | '\u{200B}'..='\u{200F}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2060}'..='\u{206F}'
                | '\u{2800}'
                | '\u{3164}'
                | '\u{FE00}'..='\u{FE0F}'
                | '\u{FEFF}'
                | '\u{FFA0}'
                | '\u{FFF9}'..='\u{FFFB}'
                | '\u{E0000}'..='\u{E007F}'
        )
}

/// Le texte contient-il un caractère invisible ([`is_invisible`]) ? Le joint
/// d'emoji (U+200D) et les sélecteurs de variante restent admis dans un emoji
/// (👩‍💻, ❤️, 1️⃣) : entre deux lettres, ils seraient invisibles.
pub fn has_invisible(s: &str) -> bool {
    let chars: Vec<char> = s.chars().collect();
    let symbol = |i: usize| chars.get(i).is_some_and(|&c| !c.is_alphanumeric() && !c.is_whitespace() && !is_invisible(c));
    chars.iter().enumerate().any(|(i, &c)| match c {
        '\u{200D}' => !(i > 0 && (symbol(i - 1) || chars[i - 1] == '\u{FE0F}') && symbol(i + 1)),
        '\u{FE0E}' | '\u{FE0F}' => !(i > 0 && (symbol(i - 1) || chars.get(i + 1) == Some(&'\u{20E3}'))),
        _ => is_invisible(c),
    })
}

/// `Str::of($s)->ascii()->lower()->squish()` : ASCII, minuscules, espaces réduits.
pub fn squish_ascii(s: &str) -> String {
    deunicode(s).to_lowercase().split_whitespace().collect::<Vec<_>>().join(" ")
}

/// `Str::slug()` : ASCII, minuscules, séparateurs `-`.
pub fn slug(s: &str) -> String {
    let ascii = deunicode(&s.replace('@', " at ")).to_lowercase();
    let mut out = String::with_capacity(ascii.len());
    let mut dash = false;
    for c in ascii.chars() {
        if c.is_ascii_alphanumeric() {
            out.push(c);
            dash = false;
        } else if !dash && !out.is_empty() {
            out.push('-');
            dash = true;
        }
    }
    out.trim_end_matches('-').to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys() {
        assert_eq!(ci_key("Killián "), ci_key("killian"));
        assert_ne!(ci_key("Killian"), ci_key("Kilian"));
        assert_eq!(squish_ascii("  Iron   Mán "), "iron man");
        assert_eq!(slug("Élodie Test !"), "elodie-test");
        assert_eq!(slug("Spider-Man (2002)"), "spider-man-2002");
        assert_eq!(slug("Animé Japonais"), "anime-japonais");
    }

    #[test]
    fn invisible_characters() {
        for c in ['\u{200B}', '\u{200D}', '\u{202E}', '\u{2060}', '\u{FEFF}', '\u{00AD}', '\u{3164}', '\u{FE0F}', '\u{E0041}', '\n', '\u{7F}'] {
            assert!(is_invisible(c), "{:?}", c);
        }
        for c in "Élodie Ñandú-42 _ 😀 ü ß 日本 Ω".chars() {
            assert!(!is_invisible(c), "{:?}", c);
        }
    }

    #[test]
    fn pseudos_with_invisible_characters() {
        for p in ["Ali\u{200B}ce", "Ali\u{200D}ce", "A\u{FE0F}lice", "\u{FEFF}Alice", "Alice\u{202E}", "\u{200D}😀", "😀\u{200D}", "Ali\u{3164}"] {
            assert!(has_invisible(p), "{p:?}");
        }
        for p in ["Alice", "Élodie", "👩\u{200D}💻 Zoé", "❤\u{FE0F} Léa", "🏳\u{FE0F}\u{200D}🌈", "1\u{FE0F}\u{20E3} Max", "日本"] {
            assert!(!has_invisible(p), "{p:?}");
        }
    }
}
