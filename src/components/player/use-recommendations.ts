import { useRef, useState } from 'react'
import { api } from '@/lib/api'
import type { FaceClusterInfo, VideoFile } from '@/lib/types'
import { pickRecommendations } from './overlays'

// Random recommendations shown after playback ends. Extracted from
// video-player.tsx: the window-based client ranking answers instantly (and is
// the offline answer); the server-wide ranking then overrides it for libraries
// far beyond the loaded 500-row window.
export function useRecommendations(videos: VideoFile[], faceClusters: FaceClusterInfo[]) {
  const [recommendList, setRecommendList] = useState<VideoFile[]>([])
  const [showRecommend, setShowRecommend] = useState(false)
  const showRecommendRef = useRef(false)
  showRecommendRef.current = showRecommend

  const refreshRecommendations = (current: VideoFile) => {
    setRecommendList(pickRecommendations(current, videos, faceClusters))
    api.getRecommendations(current.id)
      .then(list => { if (list.length > 0) setRecommendList(list) })
      .catch(() => { /* offline or transient: the window answer stands */ })
  }
  const refreshRecommendationsRef = useRef(refreshRecommendations)
  refreshRecommendationsRef.current = refreshRecommendations

  return {
    recommendList, setRecommendList,
    showRecommend, setShowRecommend, showRecommendRef,
    refreshRecommendationsRef,
  }
}