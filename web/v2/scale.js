// One size rule for everything placed on the board.
//
// The ground is real size (1 m = 1 m across; heights are stretched by the "Mountain height"
// slider). Things standing on it are drawn bigger than life, so a skier is still a readable
// figure when you zoom in, the way a model railway or a tycoon game oversizes its people.
// Model them in real metres and scale them by PROP_SCALE: a 1.75 m person is 3.5 m on the board,
// a quad chair about 4.5 m wide, a two-storey house about 14 m tall.
// Pines are already ~22 m tall at scale 1 (about 1.3x a real spruce), so next to a 3.5 m skier
// they read as ~11 m trees: about right for Okemo's spruce and fir.
export const PROP_SCALE = 2;
