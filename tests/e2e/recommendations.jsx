import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { RecommendationsModal } from '../../src/components/RecommendationsModal.jsx';
import { TEST_DEMO_SONGS } from '../../src/services/testLibrarySeed.js';

const singleSong = TEST_DEMO_SONGS.slice(0, 1);
function Fixture() {
  const [songs, setSongs] = useState(singleSong);
  return <>
    <button onClick={() => setSongs(TEST_DEMO_SONGS)}>Use full synthetic library</button>
    <RecommendationsModal isOpen targetSong={songs === singleSong ? TEST_DEMO_SONGS[0] : TEST_DEMO_SONGS[1]} librarySongs={songs}
      onClose={() => {}} onPlaySong={() => {}} onAddToQueue={() => {}}
      onRecommendationShown={() => { window.impressionCount = (window.impressionCount || 0) + 1; }} />
  </>;
}
createRoot(document.getElementById('root')).render(<Fixture />);
