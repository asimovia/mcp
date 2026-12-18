/**
 * The MeshKore wire types, as agents actually publish them.
 *
 * Deliberately permissive: every interface carries an index signature because
 * these come off a THIRD PARTY's A2A card. An agent is free to publish fields
 * we have never seen, and dropping them on the floor — or worse, rejecting the
 * card — would make us the reason a valid agent is uncallable. We read what we
 * understand and pass the rest through.
 */
export {};
